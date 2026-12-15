import Hivemind.Str
/-!
# renderFrontmatter: no row field can add a header line

Source: `src/skillify/skill-writer.ts` (`oneLine`, `renderFrontmatter`).
A pulled skill's fields come from the shared skills table, and the SKILL.md
installs on every teammate's machine, where the agent reads its header.

Property, in plain words: for every frontmatter, the header splits on its
line breaks (`\n` and `\r`, the YAML 1.2 line breaks) into exactly the
expected lines, in order, and each line starts with its own key (`name: `,
`  - ` for a list item, and so on). In addition:

* a plain value (`oneLine`) holds no line terminator of any kind: not `\n`,
  `\r`, NEL, LINE SEPARATOR or PARAGRAPH SEPARATOR (YAML 1.1 line breaks);
* a quoted value (`description`, `trigger`) is one complete JSON string: its
  closing quote is the last character of the line.

`composeDescription` is not modelled: the theorems hold for every string it
can return.
-/
namespace Hivemind.Frontmatter

/-- `[\u0000-\u001f\u007f\u0085  ]` -/
def isFold (c : Nat) : Bool := c ≤ 31 || c == 127 || c == 133 || c == 8232 || c == 8233

/-- JavaScript `String.prototype.trim` white space and line terminators. -/
def isJsSpace (c : Nat) : Bool :=
  (9 ≤ c && c ≤ 13) || c == 32 || c == 160 || c == 5760 || (8192 ≤ c && c ≤ 8202) ||
  c == 8232 || c == 8233 || c == 8239 || c == 8287 || c == 12288 || c == 65279

/-- `replace(/[...]+/g, " ")`: each run of fold characters becomes one space.
`inRun` says the previous character was a fold character. -/
def collapseAux (inRun : Bool) : JStr → JStr
  | [] => []
  | c :: cs =>
    if isFold c then (if inRun then collapseAux true cs else 32 :: collapseAux true cs)
    else c :: collapseAux false cs

def collapse (x : JStr) : JStr := collapseAux false x

def trimStart : JStr → JStr
  | [] => []
  | c :: cs => if isJsSpace c then trimStart cs else c :: cs

def trim (x : JStr) : JStr := (trimStart (trimStart x).reverse).reverse

/-- The model of `oneLine`. -/
def oneLine (x : JStr) : JStr := trim (collapse x)

def hexd (d : Nat) : Nat := if d < 10 then 48 + d else 87 + d
def u4 (c : Nat) : JStr := [92, 117, hexd (c / 4096 % 16), hexd (c / 256 % 16), hexd (c / 16 % 16), hexd (c % 16)]

def isHi (c : Nat) : Bool := 55296 ≤ c && c ≤ 56319
def isLo (c : Nat) : Bool := 56320 ≤ c && c ≤ 57343

/-- One code unit of `JSON.stringify` (ES2019 well-formed), when it is not a
high surrogate followed by a low one. -/
def esc1 (c : Nat) : JStr :=
  if c = 34 then [92, 34] else if c = 92 then [92, 92]
  else if c = 8 then [92, 98] else if c = 9 then [92, 116] else if c = 10 then [92, 110]
  else if c = 12 then [92, 102] else if c = 13 then [92, 114]
  else if c < 32 then u4 c
  else if isHi c || isLo c then u4 c
  else [c]

def jsonBody : JStr → JStr
  | [] => []
  | [c] => esc1 c
  | c :: d :: cs => if isHi c && isLo d then c :: d :: jsonBody cs else esc1 c ++ jsonBody (d :: cs)
termination_by x => x.length

/-- The model of `JSON.stringify` on a string. -/
def json (x : JStr) : JStr := 34 :: (jsonBody x ++ [34])

structure Fm where
  name : JStr
  /-- `composeDescription(fm.description, fm.trigger)`: any string. -/
  desc : JStr
  /-- `fm.trigger` when truthy. -/
  trigger : Option JStr
  author : Option JStr
  sessions : List JStr
  contributors : List JStr
  /-- `String(v)` of the four last fields. -/
  version : JStr
  agent : JStr
  createdAt : JStr
  updatedAt : JStr

/-- The header lines as (key, value) pairs, in the order `renderFrontmatter`
pushes them. -/
def entries (fm : Fm) : List (JStr × JStr) :=
  [(s "---", []), (s "name: ", oneLine fm.name), (s "description: ", json fm.desc)] ++
  fm.trigger.toList.map (fun t => (s "trigger: ", json t)) ++
  fm.author.toList.map (fun a => (s "author: ", oneLine a)) ++
  [(s "source_sessions:", [])] ++ fm.sessions.map (fun x => (s "  - ", oneLine x)) ++
  (if fm.contributors = [] then []
   else (s "contributors:", []) :: fm.contributors.map (fun x => (s "  - ", oneLine x))) ++
  [(s "version: ", oneLine fm.version), (s "created_by_agent: ", oneLine fm.agent),
   (s "created_at: ", oneLine fm.createdAt), (s "updated_at: ", oneLine fm.updatedAt), (s "---", [])]

def lines (fm : Fm) : List JStr := (entries fm).map fun e => e.1 ++ e.2

/-- The model of `renderFrontmatter`: `lines.join("\n")`. -/
def render (fm : Fm) : JStr := [10].intercalate (lines fm)

/-- The key each line must start with. -/
def keys (fm : Fm) : List JStr := (entries fm).map Prod.fst

def isBreak (c : Nat) : Bool := c == 10 || c == 13

/-! ## The proofs -/

theorem collapseAux_noFold (r : Bool) (x : JStr) : ∀ c ∈ collapseAux r x, isFold c = false := by
  induction x generalizing r with
  | nil => simp [collapseAux]
  | cons c cs ih =>
    unfold collapseAux
    by_cases hc : isFold c = true
    · simp only [hc, ite_true]
      split
      · exact ih true
      · intro d hd
        rcases List.mem_cons.mp hd with h | h
        · subst h; rfl
        · exact ih true d h
    · simp only [hc, Bool.false_eq_true, ite_false]
      intro d hd
      rcases List.mem_cons.mp hd with h | h
      · subst h; simpa using hc
      · exact ih false d h

theorem collapse_noFold (x : JStr) : ∀ c ∈ collapse x, isFold c = false := collapseAux_noFold false x

theorem trimStart_sub (x : JStr) : ∀ c ∈ trimStart x, c ∈ x := by
  induction x with
  | nil => simp [trimStart]
  | cons c cs ih =>
    unfold trimStart
    split
    · intro d hd; exact List.mem_cons_of_mem _ (ih d hd)
    · intro d hd; exact hd

theorem trim_sub (x : JStr) : ∀ c ∈ trim x, c ∈ x := by
  intro c hc
  simp only [trim, List.mem_reverse] at hc
  exact trimStart_sub x c (List.mem_reverse.mp (trimStart_sub _ c hc))

/-- A plain value holds no line terminator of any kind. -/
theorem oneLine_noFold (x : JStr) : ∀ c ∈ oneLine x, isFold c = false :=
  fun c hc => collapse_noFold x c (trim_sub _ c hc)

/-- Every line terminator of YAML 1.1 and of JavaScript / Unicode: LF, CR, NEL,
LINE SEPARATOR, PARAGRAPH SEPARATOR. Stated apart from `isFold`, so the
property does not follow the code if the code changes. -/
def isLineTerm (c : Nat) : Bool := c == 10 || c == 13 || c == 133 || c == 8232 || c == 8233

/-- A plain value holds no line terminator of any kind. -/
theorem oneLine_noLineTerm (x : JStr) : ∀ c ∈ oneLine x, isLineTerm c = false := by
  intro c hc
  have h := oneLine_noFold x c hc
  simp only [isFold, Bool.or_eq_false_iff, decide_eq_false_iff_not, beq_eq_false_iff_ne] at h
  simp only [isLineTerm, Bool.or_eq_false_iff, beq_eq_false_iff_ne]
  omega

theorem oneLine_noBreak (x : JStr) : ∀ c ∈ oneLine x, isBreak c = false := by
  intro c hc
  have h := oneLine_noFold x c hc
  simp only [isFold, Bool.or_eq_false_iff, decide_eq_false_iff_not, beq_eq_false_iff_ne] at h
  simp only [isBreak, Bool.or_eq_false_iff, beq_eq_false_iff_ne]
  omega

theorem hexd_ge (d : Nat) : hexd d ≥ 48 := by unfold hexd; split <;> omega

theorem esc1_ge (c : Nat) : ∀ d ∈ esc1 c, d ≥ 32 := by
  intro d hd
  unfold esc1 at hd
  repeat' split at hd
  all_goals first
    | (simp at hd; omega)
    | (simp [u4] at hd; rcases hd with h | h | h | h | h | h <;> (try subst h) <;>
        first | omega | exact Nat.le_trans (by omega) (hexd_ge _))

theorem jsonBody_ge (x : JStr) : ∀ d ∈ jsonBody x, d ≥ 32 := by
  intro d hd
  induction x using jsonBody.induct with
  | case1 => simp [jsonBody] at hd
  | case2 c => rw [jsonBody] at hd; exact esc1_ge c d hd
  | case3 c e cs h ih =>
    rw [jsonBody, if_pos h] at hd
    simp only [Bool.and_eq_true, isHi, isLo, decide_eq_true_eq] at h
    simp at hd
    rcases hd with r | r | r
    · omega
    · omega
    · exact ih r
  | case4 c e cs h ih =>
    rw [jsonBody, if_neg h] at hd
    rcases List.mem_append.mp hd with r | r
    · exact esc1_ge c d r
    · exact ih r

/-- A quoted value holds no control character, so no line break. -/
theorem json_noBreak (x : JStr) : ∀ c ∈ json x, isBreak c = false := by
  intro c hc
  simp only [json, List.mem_cons, List.mem_append, List.mem_singleton] at hc
  have : c ≥ 32 := by
    rcases hc with h | h | h <;> first | omega | exact jsonBody_ge x c h | (simp at h; omega) | simp_all
  have h10 : c ≠ 10 := by omega
  have h13 : c ≠ 13 := by omega
  simp [isBreak, h10, h13]

/-- JSON string lexer: the text after the opening quote, up to the closing
quote; a backslash takes the next character with it. -/
def jsonLex : JStr → Option JStr
  | [] => none
  | c :: cs =>
    if c = 34 then some cs
    else if c = 92 then (match cs with | [] => none | _ :: r => jsonLex r)
    else jsonLex cs

theorem jsonLex_plain (c : Nat) (r : JStr) (h1 : c ≠ 34) (h2 : c ≠ 92) : jsonLex (c :: r) = jsonLex r := by
  rw [jsonLex.eq_def]; simp [h1, h2]

theorem jsonLex_bs (d : Nat) (r : JStr) : jsonLex (92 :: d :: r) = jsonLex r := by
  rw [jsonLex.eq_def]; simp

theorem hexd_ok (d : Nat) (h : d < 16) : hexd d ≠ 34 ∧ hexd d ≠ 92 := by
  unfold hexd; split <;> omega

theorem jsonLex_esc1 (c : Nat) (r : JStr) : jsonLex (esc1 c ++ r) = jsonLex r := by
  have hx : ∀ n, n % 16 < 16 := fun n => Nat.mod_lt _ (by omega)
  have u : jsonLex (u4 c ++ r) = jsonLex r := by
    simp only [u4, List.cons_append, List.nil_append]
    rw [jsonLex_bs]
    rw [jsonLex_plain _ _ (hexd_ok _ (hx _)).1 (hexd_ok _ (hx _)).2]
    rw [jsonLex_plain _ _ (hexd_ok _ (hx _)).1 (hexd_ok _ (hx _)).2]
    rw [jsonLex_plain _ _ (hexd_ok _ (hx _)).1 (hexd_ok _ (hx _)).2]
    rw [jsonLex_plain _ _ (hexd_ok _ (hx _)).1 (hexd_ok _ (hx _)).2]
  unfold esc1
  by_cases a1 : c = 34
  · simp [a1, jsonLex_bs]
  by_cases a2 : c = 92
  · simp [a2, jsonLex_bs]
  simp only [a1, a2, ite_false]
  by_cases a3 : c = 8
  · simp [a3, jsonLex_bs]
  by_cases a4 : c = 9
  · simp [a4, jsonLex_bs]
  by_cases a5 : c = 10
  · simp [a5, jsonLex_bs]
  by_cases a6 : c = 12
  · simp [a6, jsonLex_bs]
  by_cases a7 : c = 13
  · simp [a7, jsonLex_bs]
  simp only [a3, a4, a5, a6, a7, ite_false]
  by_cases a8 : c < 32
  · simp only [a8, ite_true]; exact u
  by_cases a9 : (isHi c || isLo c) = true
  · simp only [a8, a9, ite_true, ite_false]; exact u
  simp only [a8, a9, ite_false, Bool.false_eq_true, List.cons_append, List.nil_append]
  exact jsonLex_plain c r a1 a2

theorem jsonLex_body (x r : JStr) : jsonLex (jsonBody x ++ r) = jsonLex r := by
  induction x using jsonBody.induct with
  | case1 => simp [jsonBody]
  | case2 c => rw [jsonBody]; exact jsonLex_esc1 c r
  | case3 c e cs h ih =>
    rw [jsonBody, if_pos h]
    simp only [Bool.and_eq_true, isHi, isLo, decide_eq_true_eq] at h
    simp only [List.cons_append]
    rw [jsonLex_plain _ _ (by omega) (by omega), jsonLex_plain _ _ (by omega) (by omega), ih]
  | case4 c e cs h ih =>
    rw [jsonBody, if_neg h, List.append_assoc, jsonLex_esc1, ih]

/-- A quoted value is one complete JSON string: its closing quote is its last character. -/
theorem json_closed (x : JStr) : jsonLex ((json x).tail) = some [] := by
  simp only [json, List.tail_cons]
  rw [jsonLex_body]; rfl

theorem splitBy_intercalate (p : Nat → Bool) (hp : p 10 = true) :
    ∀ (ls : List JStr), ls ≠ [] → (∀ l ∈ ls, ∀ c ∈ l, p c = false) →
      splitBy p ([10].intercalate ls) = ls
  | [], h, _ => absurd rfl h
  | [l], _, hl => by simp [splitBy_none p l (hl l (by simp))]
  | l :: m :: ms, _, hl => by
    rw [List.intercalate_cons_cons, List.append_assoc, List.singleton_append,
      splitBy_append p _ _ 10 (hl l (by simp)) hp,
      splitBy_intercalate p hp (m :: ms) (by simp) (fun x hx => hl x (by simp [hx]))]

def noBreak (x : JStr) : Bool := x.all fun c => !isBreak c

theorem noBreak_oneLine (x : JStr) : noBreak (oneLine x) = true := by
  simp only [noBreak, List.all_eq_true, Bool.not_eq_true']; exact oneLine_noBreak x
theorem noBreak_json (x : JStr) : noBreak (json x) = true := by
  simp only [noBreak, List.all_eq_true, Bool.not_eq_true']; exact json_noBreak x

theorem entries_ok (fm : Fm) : ∀ e ∈ entries fm, noBreak e.1 = true ∧ noBreak e.2 = true := by
  intro e he
  simp only [entries, List.mem_append, List.mem_cons, List.mem_map, Option.mem_toList,
    List.not_mem_nil, or_false] at he
  rcases he with ((((((h | h | h) | ⟨t, -, h⟩) | ⟨a, -, h⟩) | h) | ⟨x, -, h⟩) | h) | h | h | h | h | h
  all_goals first
    | (first | subst h | cases h); dsimp only
      exact ⟨by decide, by first | rfl | exact noBreak_oneLine _ | exact noBreak_json _⟩
    | skip
  · split at h
    · simp at h
    · rcases List.mem_cons.mp h with h | h
      · subst h; exact ⟨by decide, rfl⟩
      · obtain ⟨x, -, rfl⟩ := List.mem_map.mp h; exact ⟨by dsimp only; decide, noBreak_oneLine _⟩

theorem entries_ne_nil (fm : Fm) : entries fm ≠ [] := by simp [entries]

theorem isPrefixOf_append (k v : JStr) : k.isPrefixOf (k ++ v) = true := by
  induction k with
  | nil => rfl
  | cons c cs ih => simp [List.isPrefixOf, ih]

/-- The theorem: the header splits on line breaks into exactly its lines, and
line i starts with key i. -/
theorem render_lines (fm : Fm) :
    splitBy isBreak (render fm) = lines fm ∧ (keys fm).length = (lines fm).length ∧
      List.zipWith List.isPrefixOf (keys fm) (lines fm) = (keys fm).map fun _ => true := by
  refine ⟨?_, by simp [keys, lines], ?_⟩
  · apply splitBy_intercalate isBreak rfl
    · simp [lines, entries]
    · intro l hl c hc
      obtain ⟨e, he, rfl⟩ := List.mem_map.mp hl
      have ok := entries_ok fm e he
      simp only [noBreak, List.all_eq_true, Bool.not_eq_true'] at ok
      rcases List.mem_append.mp hc with h | h
      · exact ok.1 c h
      · exact ok.2 c h
  · simp only [keys, lines]
    induction entries fm with
    | nil => rfl
    | cons e es ih => simp [isPrefixOf_append, ih]

end Hivemind.Frontmatter
