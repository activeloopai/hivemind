import Hivemind.Str
/-!
# SQL literal escaping: no value can end its literal

Source: `src/utils/sql.ts` (`sqlStr`, `sqlLike`, `sqlIdent`) and the
`s.replace(/'/g, "''")` escapers in the hooks (`quoteOnly` below).

The Deeplake query endpoint takes no parameters, so each value is put between
single quotes. PostgreSQL reads a quoted literal in one of two ways:

* standard (`'...'` with `standard_conforming_strings = on`): only `''` is
  special;
* backslash (`E'...'`, or `'...'` with `standard_conforming_strings = off`):
  `''` and backslash escapes are special.

Properties, in plain words:

1. For every string `x`, in BOTH modes, the literal `'` + `sqlStr(x)` + `'`
   ends exactly at its closing quote, so the SQL text after it stays the
   query's own. In backslash mode its value is `x` without control
   characters; in standard mode it is that value with each backslash doubled.
2. For every `x`, in standard mode, `sqlLike(x)` is a LIKE pattern
   (with `ESCAPE '\'`) that matches only the literal text `x` (without control
   characters): it has no live `%` or `_`.
3. `sqlIdent(x)` returns only names of `[A-Za-z0-9_]`, so `"name"` cannot end
   its quotes.
4. `x.replace(/'/g, "''")` is safe in standard mode only: one string ends its
   literal early in backslash mode (a proven counterexample).
-/
namespace Hivemind.Sql

/-- `[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]` -/
def isCtl (c : Nat) : Bool :=
  (1 ≤ c && c ≤ 8) || c == 11 || c == 12 || (14 ≤ c && c ≤ 31) || c == 127

/-- The model of `sqlStr`: four passes, as in the source. -/
def sqlStr (x : JStr) : JStr :=
  (((x.flatMap fun c => if c = 92 then [92, 92] else [c]).flatMap
      fun c => if c = 39 then [39, 39] else [c]).filter (· != 0)).filter (!isCtl ·)

/-- The model of `sqlLike`. -/
def sqlLike (x : JStr) : JStr :=
  ((sqlStr x).flatMap fun c => if c = 37 then [92, 37] else [c]).flatMap
    fun c => if c = 95 then [92, 95] else [c]

/-- The model of the `/^[a-zA-Z_][a-zA-Z0-9_]*$/` check in `sqlIdent`. -/
def identChar (c : Nat) : Bool := (65 ≤ c && c ≤ 90) || (97 ≤ c && c ≤ 122) || c == 95 || (48 ≤ c && c ≤ 57)
def identOk : JStr → Bool
  | [] => false
  | c :: cs => (identChar c && !(48 ≤ c && c ≤ 57)) && cs.all identChar

/-- The model of `sqlIdent`: the name, or an error. -/
def sqlIdent (x : JStr) : Option JStr := if identOk x then some x else none

/-- The model of `x.replace(/'/g, "''")`. -/
def quoteOnly (x : JStr) : JStr := x.flatMap fun c => if c = 39 then [39, 39] else [c]

/-! ## PostgreSQL string literal lexers

Each reads the text after the opening quote and returns the literal's value
and the text after its closing quote. A backslash escape other than `\\` and
`\'` returns `none` (not modelled); the theorems show it never occurs. -/

def lexStd (acc : JStr) : JStr → Option (JStr × JStr)
  | [] => none
  | c :: cs =>
    if c = 39 then
      match cs with
      | 39 :: ds => lexStd (39 :: acc) ds
      | _ => some (acc.reverse, cs)
    else lexStd (c :: acc) cs

def lexE (acc : JStr) : JStr → Option (JStr × JStr)
  | [] => none
  | c :: cs =>
    if c = 39 then
      match cs with
      | 39 :: ds => lexE (39 :: acc) ds
      | _ => some (acc.reverse, cs)
    else if c = 92 then
      match cs with
      | 92 :: ds => lexE (92 :: acc) ds
      | 39 :: ds => lexE (39 :: acc) ds
      | _ => none
    else lexE (c :: acc) cs

/-- LIKE with `ESCAPE '\'`: the literal text a pattern matches, or `none` if
it has a live wildcard or a dangling escape. -/
def likeLit : JStr → Option JStr
  | [] => some []
  | c :: cs =>
    if c = 92 then
      match cs with
      | d :: ds => (likeLit ds).map (d :: ·)
      | [] => none
    else if c = 37 ∨ c = 95 then none
    else (likeLit cs).map (c :: ·)

/-- What survives: `x` without NUL and control characters. -/
def clean (x : JStr) : JStr := x.filter fun c => c != 0 && !isCtl c

/-! ## The proofs -/

/-- One code unit of `sqlStr`. -/
def enc (c : Nat) : JStr :=
  if c = 92 then [92, 92] else if c = 39 then [39, 39] else if c = 0 ∨ isCtl c then [] else [c]

theorem sqlStr_eq (x : JStr) : sqlStr x = x.flatMap enc := by
  induction x with
  | nil => rfl
  | cons c cs ih =>
    simp only [sqlStr] at *
    simp only [List.flatMap_cons, List.flatMap_append, List.filter_append, ih]
    congr 1
    by_cases h92 : c = 92
    · subst h92; rfl
    by_cases h39 : c = 39
    · subst h39; rfl
    by_cases h0 : c = 0
    · subst h0; rfl
    by_cases hc : isCtl c = true
    · simp [enc, h92, h39, h0, hc]
    · simp [enc, h92, h39, h0, hc]

theorem enc_92 : enc 92 = [92, 92] := rfl
theorem enc_39 : enc 39 = [39, 39] := rfl
theorem enc_drop (c : Nat) (h : c = 0 ∨ isCtl c = true) : enc c = [] := by
  unfold enc
  have h92 : c ≠ 92 := by rintro rfl; simp [isCtl] at h
  have h39 : c ≠ 39 := by rintro rfl; simp [isCtl] at h
  simp [h92, h39, h]
theorem enc_keep (c : Nat) (h92 : c ≠ 92) (h39 : c ≠ 39) (h : ¬(c = 0 ∨ isCtl c = true)) : enc c = [c] := by
  simp [enc, h92, h39, h]

theorem clean_cons (c : Nat) (cs : JStr) :
    clean (c :: cs) = if c = 0 ∨ isCtl c = true then clean cs else c :: clean cs := by
  by_cases h : c = 0 ∨ isCtl c = true
  · have : (c != 0 && !isCtl c) = false := by rcases h with h | h <;> simp [h]
    simp [clean, List.filter_cons, this, h]
  · have : (c != 0 && !isCtl c) = true := by simp only [not_or] at h; simp [h.1, h.2]
    simp [clean, List.filter_cons, this, h]

theorem lexE_enc (acc x rest : JStr) :
    lexE acc (x.flatMap enc ++ rest) = lexE ((clean x).reverse ++ acc) rest := by
  induction x generalizing acc with
  | nil => rfl
  | cons c cs ih =>
    rw [List.flatMap_cons, List.append_assoc, clean_cons]
    by_cases h92 : c = 92
    · subst h92; rw [enc_92]; simp only [List.cons_append, List.nil_append]
      rw [lexE.eq_def]; simp [ih, isCtl]
    by_cases h39 : c = 39
    · subst h39; rw [enc_39]; simp only [List.cons_append, List.nil_append]
      rw [lexE.eq_def]; simp [ih, isCtl]
    by_cases hz : c = 0 ∨ isCtl c = true
    · rw [enc_drop c hz, if_pos hz, List.nil_append, ih]
    · rw [enc_keep c h92 h39 hz, if_neg hz]; simp only [List.cons_append, List.nil_append]
      rw [lexE.eq_def]; simp [h92, h39, ih]

/-- In standard mode the doubled backslash stays two characters. -/
def stdVal (x : JStr) : JStr := (clean x).flatMap fun c => if c = 92 then [92, 92] else [c]

theorem lexStd_enc (acc x rest : JStr) :
    lexStd acc (x.flatMap enc ++ rest) = lexStd ((stdVal x).reverse ++ acc) rest := by
  induction x generalizing acc with
  | nil => rfl
  | cons c cs ih =>
    rw [List.flatMap_cons, List.append_assoc, stdVal, clean_cons]
    by_cases h92 : c = 92
    · subst h92; rw [enc_92]; simp only [List.cons_append, List.nil_append]
      rw [lexStd.eq_def]; simp only [if_neg (by decide : (92:Nat) ≠ 39)]
      rw [lexStd.eq_def]; simp [ih, isCtl, stdVal]
    by_cases h39 : c = 39
    · subst h39; rw [enc_39]; simp only [List.cons_append, List.nil_append]
      rw [lexStd.eq_def]; simp [ih, isCtl, stdVal]
    by_cases hz : c = 0 ∨ isCtl c = true
    · rw [enc_drop c hz, if_pos hz, List.nil_append, ih, stdVal]
    · rw [enc_keep c h92 h39 hz, if_neg hz]; simp only [List.cons_append, List.nil_append]
      rw [lexStd.eq_def]; simp [h92, h39, ih, stdVal]

/-- Property 1, backslash mode (`E'...'`, or `standard_conforming_strings = off`). -/
theorem sqlStr_backslash_mode (x rest : JStr) (h : rest.head? ≠ some 39) :
    lexE [] (sqlStr x ++ 39 :: rest) = some (clean x, rest) := by
  rw [sqlStr_eq, lexE_enc, lexE.eq_def]
  cases rest with
  | nil => simp
  | cons d ds =>
    have hd : d ≠ 39 := by simpa using h
    simp [hd]

/-- Property 1, standard mode. -/
theorem sqlStr_standard_mode (x rest : JStr) (h : rest.head? ≠ some 39) :
    lexStd [] (sqlStr x ++ 39 :: rest) = some (stdVal x, rest) := by
  rw [sqlStr_eq, lexStd_enc, lexStd.eq_def]
  cases rest with
  | nil => simp
  | cons d ds =>
    have hd : d ≠ 39 := by simpa using h
    simp [hd]

/-- One code unit of the `sqlLike` text. -/
def encL (c : Nat) : JStr :=
  if c = 92 then [92, 92] else if c = 39 then [39, 39]
  else if c = 0 ∨ isCtl c then [] else if c = 37 then [92, 37] else if c = 95 then [92, 95] else [c]

theorem sqlLike_eq (x : JStr) : sqlLike x = x.flatMap encL := by
  rw [sqlLike, sqlStr_eq]
  induction x with
  | nil => rfl
  | cons c cs ih =>
    simp only [List.flatMap_cons, List.flatMap_append, ih]
    congr 1
    by_cases h92 : c = 92
    · subst h92; rfl
    by_cases h39 : c = 39
    · subst h39; rfl
    by_cases hz : c = 0 ∨ isCtl c = true
    · rw [enc_drop c hz]; simp [encL, h92, h39, hz]
    rw [enc_keep c h92 h39 hz]
    by_cases h37 : c = 37
    · subst h37; rfl
    by_cases h95 : c = 95
    · subst h95; rfl
    simp [encL, h92, h39, hz, h37, h95]

/-- The standard-mode value of the `sqlLike` text, code unit by code unit. -/
def likeVal (c : Nat) : JStr :=
  if c = 92 then [92, 92] else if c = 39 then [39]
  else if c = 0 ∨ isCtl c then [] else if c = 37 then [92, 37] else if c = 95 then [92, 95] else [c]

theorem likeLit_val_cons (c : Nat) (cs : JStr) :
    likeLit (likeVal c ++ cs) = (likeLit cs).map (fun r => (clean [c]) ++ r) := by
  by_cases h92 : c = 92
  · subst h92; simp [likeVal, likeLit, clean, isCtl]
  by_cases h39 : c = 39
  · subst h39; simp [likeVal, clean, isCtl]; rw [likeLit.eq_def]; simp
  by_cases hz : c = 0 ∨ isCtl c = true
  · have : clean [c] = [] := by rw [clean_cons, if_pos hz]; rfl
    simp [likeVal, h92, h39, hz, this]
  have hk : clean [c] = [c] := by rw [clean_cons, if_neg hz]; rfl
  by_cases h37 : c = 37
  · subst h37; simp [likeVal, isCtl, hk, likeLit]
  by_cases h95 : c = 95
  · subst h95; simp [likeVal, isCtl, hk, likeLit]
  simp only [likeVal, h92, h39, hz, h37, h95, ite_false, List.cons_append, List.nil_append, hk]
  rw [likeLit.eq_def]; simp [h92, h37, h95]

theorem likeLit_val (x : JStr) : likeLit (x.flatMap likeVal) = some (clean x) := by
  induction x with
  | nil => rfl
  | cons c cs ih =>
    rw [List.flatMap_cons, likeLit_val_cons, ih]
    have : clean (c :: cs) = clean [c] ++ clean cs := by
      rw [clean_cons, clean_cons]; split <;> rfl
    simp [this]

theorem lexStd_encL (acc x rest : JStr) :
    lexStd acc (x.flatMap encL ++ rest) = lexStd ((x.flatMap likeVal).reverse ++ acc) rest := by
  induction x generalizing acc with
  | nil => rfl
  | cons c cs ih =>
    rw [List.flatMap_cons, List.flatMap_cons, List.append_assoc]
    by_cases h92 : c = 92
    · subst h92
      show lexStd acc (92 :: 92 :: _) = _
      rw [lexStd.eq_def]; simp only [if_neg (by decide : (92:Nat) ≠ 39)]
      rw [lexStd.eq_def]; simp only [if_neg (by decide : (92:Nat) ≠ 39)]
      simp only [List.append_eq, List.nil_append]; rw [ih]; simp [likeVal, isCtl]
    by_cases h39 : c = 39
    · subst h39
      show lexStd acc (39 :: 39 :: _) = _
      rw [lexStd.eq_def]; simp only [ite_true]
      simp only [List.append_eq, List.nil_append]; rw [ih]; simp [likeVal, isCtl]
    by_cases hz : c = 0 ∨ isCtl c = true
    · have e1 : encL c = [] := by simp [encL, h92, h39, hz]
      have e2 : likeVal c = [] := by simp [likeVal, h92, h39, hz]
      rw [e1, e2, List.nil_append, ih]; simp
    by_cases h37 : c = 37
    · subst h37
      show lexStd acc (92 :: 37 :: _) = _
      rw [lexStd.eq_def]; simp only [if_neg (by decide : (92:Nat) ≠ 39)]
      rw [lexStd.eq_def]; simp only [if_neg (by decide : (37:Nat) ≠ 39)]
      simp only [List.append_eq, List.nil_append]; rw [ih]; simp [likeVal, isCtl]
    by_cases h95 : c = 95
    · subst h95
      show lexStd acc (92 :: 95 :: _) = _
      rw [lexStd.eq_def]; simp only [if_neg (by decide : (92:Nat) ≠ 39)]
      rw [lexStd.eq_def]; simp only [if_neg (by decide : (95:Nat) ≠ 39)]
      simp only [List.append_eq, List.nil_append]; rw [ih]; simp [likeVal, isCtl]
    have e1 : encL c = [c] := by simp [encL, h92, h39, hz, h37, h95]
    have e2 : likeVal c = [c] := by simp [likeVal, h92, h39, hz, h37, h95]
    rw [e1, e2]
    show lexStd acc (c :: _) = _
    rw [lexStd.eq_def]; simp only [if_neg h39]
    simp only [List.append_eq, List.nil_append]; rw [ih]; simp

/-- Property 2: in standard mode, the literal ends at its quote and the
pattern matches only `x` (without control characters) as plain text. -/
theorem sqlLike_standard_mode (x rest : JStr) (h : rest.head? ≠ some 39) :
    ∃ v, lexStd [] (sqlLike x ++ 39 :: rest) = some (v, rest) ∧ likeLit v = some (clean x) := by
  refine ⟨x.flatMap likeVal, ?_, likeLit_val x⟩
  rw [sqlLike_eq, lexStd_encL, lexStd.eq_def]
  cases rest with
  | nil => simp
  | cons d ds =>
    have hd : d ≠ 39 := by simpa using h
    simp [hd]

/-- Property 3. -/
theorem sqlIdent_chars (x y : JStr) (h : sqlIdent x = some y) :
    y = x ∧ y ≠ [] ∧ ∀ c ∈ y, identChar c = true := by
  unfold sqlIdent at h
  split at h
  · rename_i hok
    cases h
    refine ⟨rfl, ?_, ?_⟩
    · intro e; subst e; simp [identOk] at hok
    · cases x with
      | nil => simp [identOk] at hok
      | cons c cs =>
        simp only [identOk, Bool.and_eq_true, List.all_eq_true] at hok
        intro d hd
        rcases List.mem_cons.mp hd with e | e
        · subst e; exact hok.1.1
        · exact hok.2 d e
  · cases h

theorem identChar_not_quote (c : Nat) (h : identChar c = true) : c ≠ 34 := by
  intro e; subst e; simp [identChar] at h

/-! ## Property 4: `''` only -/

theorem lexStd_quoteOnly (acc x rest : JStr) :
    lexStd acc (quoteOnly x ++ rest) = lexStd (x.reverse ++ acc) rest := by
  induction x generalizing acc with
  | nil => rfl
  | cons c cs ih =>
    simp only [quoteOnly, List.flatMap_cons, List.append_assoc] at *
    by_cases h39 : c = 39
    · subst h39; rw [lexStd.eq_def]; simp [ih]
    · simp only [h39, ite_false, List.cons_append, List.nil_append]
      rw [lexStd.eq_def]; simp [h39, ih]

theorem quoteOnly_standard_mode (x rest : JStr) (h : rest.head? ≠ some 39) :
    lexStd [] (quoteOnly x ++ 39 :: rest) = some (x, rest) := by
  rw [lexStd_quoteOnly, lexStd.eq_def]
  cases rest with
  | nil => simp
  | cons d ds =>
    have hd : d ≠ 39 := by simpa using h
    simp [hd]

/-- In backslash mode, `\'` followed by text ends the literal early. -/
theorem quoteOnly_backslash_mode_breaks :
    -- x = `\';--`: the literal ends after `\''` and `;--` is read as SQL text.
    lexE [] (quoteOnly [92, 39, 59, 45, 45] ++ [39]) = some ([39], [59, 45, 45, 39]) := by
  rfl

end Hivemind.Sql
