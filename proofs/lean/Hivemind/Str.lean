/-!
# JavaScript strings

A JavaScript string is a sequence of UTF-16 code units, and a lone surrogate
is a legal element. Lean's `Char` excludes surrogates, so every model here
works on `JStr := List Nat`, one number per code unit, exactly as
`String.prototype.charCodeAt` reads it.
-/
namespace Hivemind

abbrev JStr := List Nat

/-- The code units of an ASCII literal, for writing constants. -/
def s (x : String) : JStr := x.toList.map Char.toNat

/-- `List.splitOn` for a set of separator code units (keeps empty pieces). -/
def splitBy (p : Nat → Bool) : JStr → List JStr
  | [] => [[]]
  | c :: cs =>
    match splitBy p cs with
    | [] => [[]]  -- unreachable: splitBy never returns []
    | l :: ls => if p c then [] :: l :: ls else (c :: l) :: ls

theorem splitBy_ne_nil (p : Nat → Bool) (x : JStr) : splitBy p x ≠ [] := by
  induction x with
  | nil => simp [splitBy]
  | cons c cs ih =>
    unfold splitBy
    cases h : splitBy p cs with
    | nil => exact absurd h ih
    | cons l ls => by_cases hc : p c <;> simp [hc]

/-- No element of `x` satisfies `p`: splitting on `p` gives `x` back whole. -/
theorem splitBy_none (p : Nat → Bool) (x : JStr) (h : ∀ c ∈ x, p c = false) :
    splitBy p x = [x] := by
  induction x with
  | nil => rfl
  | cons c cs ih =>
    have hc : p c = false := h c (by simp)
    have ih' := ih (fun d hd => h d (by simp [hd]))
    simp [splitBy, ih', hc]

/-- Splitting `x ++ [sep] ++ y` where `x` has no separator. -/
theorem splitBy_append (p : Nat → Bool) (x y : JStr) (sep : Nat)
    (hx : ∀ c ∈ x, p c = false) (hs : p sep = true) :
    splitBy p (x ++ sep :: y) = x :: splitBy p y := by
  induction x with
  | nil =>
    simp only [List.nil_append, splitBy]
    cases h : splitBy p y with
    | nil => exact absurd h (splitBy_ne_nil p y)
    | cons l ls => simp [hs]
  | cons c cs ih =>
    have hc : p c = false := hx c (by simp)
    have ih' := ih (fun d hd => hx d (by simp [hd]))
    simp only [List.cons_append, splitBy, ih', hc]
    simp

end Hivemind
