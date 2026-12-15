import Hivemind.Str
/-!
# isSafeRepoRelPath: an accepted path stays inside its root

Source: `src/utils/repo-path.ts`

```ts
export function isSafeRepoRelPath(rel: string): boolean {
  if (typeof rel !== "string" || rel === "") return false;
  if (/[\\\0]/.test(rel) || /^[a-zA-Z]:/.test(rel)) return false;
  return rel.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}
```

Property, in plain words: if `isSafeRepoRelPath(rel)` is true, then for
every root, normalising `root/rel` (as `path.join` and `path.resolve` do, on
POSIX with `/` and on Windows with `/` and `\`) keeps every segment of the
root and adds at least one more: the result is strictly inside the root.
-/
namespace Hivemind.RepoPath

def isSlash (c : Nat) : Bool := c == 47
def isWinSep (c : Nat) : Bool := c == 47 || c == 92

def isLetter (c : Nat) : Bool := (65 ≤ c && c ≤ 90) || (97 ≤ c && c ≤ 122)

def driveLetter : JStr → Bool
  | a :: 58 :: _ => isLetter a
  | _ => false

/-- A segment that a path normaliser keeps as a name. -/
def normalSeg (seg : JStr) : Bool := seg != [] && seg != [46] && seg != [46, 46]

/-- The model of `isSafeRepoRelPath`. -/
def isSafe (rel : JStr) : Bool :=
  rel != [] && !(rel.any fun c => c == 92 || c == 0) && !driveLetter rel &&
    (splitBy isSlash rel).all normalSeg

/-- Path normalisation over segments: drop empty and `.`, let `..` remove the
last name (never above the root of an absolute path). `st` is the stack of
names, last name first. -/
def normStack (st : List JStr) : List JStr → List JStr
  | [] => st
  | seg :: segs =>
    if seg = [] ∨ seg = [46] then normStack st segs
    else if seg = [46, 46] then normStack st.tail segs
    else normStack (seg :: st) segs

theorem normStack_normal (st : List JStr) (segs : List JStr) (h : ∀ g ∈ segs, normalSeg g = true) :
    normStack st segs = segs.reverse ++ st := by
  induction segs generalizing st with
  | nil => rfl
  | cons g gs ih =>
    have hg := h g (by simp)
    simp only [normalSeg, bne_iff_ne, ne_eq, Bool.and_eq_true, decide_eq_true_eq] at hg
    rw [normStack, if_neg (fun e => e.elim hg.1.1 hg.1.2), if_neg hg.2, ih _ (fun x hx => h x (by simp [hx]))]
    simp

theorem splitBy_congr (p q : Nat → Bool) (x : JStr) (h : ∀ c ∈ x, p c = q c) :
    splitBy p x = splitBy q x := by
  induction x with
  | nil => rfl
  | cons c cs ih =>
    simp only [splitBy, h c (by simp), ih (fun d hd => h d (by simp [hd]))]

/-- The root as normalised segments, `rel` accepted: POSIX. -/
theorem safe_inside_posix (root : List JStr) (rel : JStr)
    (hroot : ∀ g ∈ root, normalSeg g = true) (h : isSafe rel = true) :
    (normStack [] (root ++ splitBy isSlash rel)).reverse = root ++ splitBy isSlash rel ∧
      (splitBy isSlash rel).length ≥ 1 := by
  simp only [isSafe, Bool.and_eq_true, List.all_eq_true] at h
  refine ⟨?_, ?_⟩
  · rw [normStack_normal]
    · simp
    · intro g hg
      rcases List.mem_append.mp hg with hg | hg
      · exact hroot g hg
      · exact h.2 g hg
  · cases e : splitBy isSlash rel with
    | nil => exact absurd e (splitBy_ne_nil _ _)
    | cons _ _ => simp

/-- Windows: `\` is a separator too, but an accepted path holds none, so it
splits the same way. -/
theorem safe_inside_windows (root : List JStr) (rel : JStr)
    (hroot : ∀ g ∈ root, normalSeg g = true) (h : isSafe rel = true) :
    (normStack [] (root ++ splitBy isWinSep rel)).reverse = root ++ splitBy isWinSep rel ∧
      splitBy isWinSep rel = splitBy isSlash rel := by
  have hsame : splitBy isWinSep rel = splitBy isSlash rel := by
    apply splitBy_congr
    intro c hc
    have hno : ¬ (c == 92 || c == 0) = true := by
      intro hb
      simp only [isSafe, Bool.and_eq_true, Bool.not_eq_true', List.any_eq_false] at h
      exact absurd hb (by simpa using h.1.1.2 c hc)
    by_cases h92 : c = 92
    · simp [h92] at hno
    · simp [isWinSep, isSlash, h92]
  refine ⟨?_, hsame⟩
  rw [hsame]
  exact (safe_inside_posix root rel hroot h).1

end Hivemind.RepoPath
