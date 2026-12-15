import Hivemind
/-! The axioms each main theorem rests on. `proofs/check.sh` fails unless
every list is a subset of `propext`, `Classical.choice`, `Quot.sound`. -/
open Hivemind
#print axioms Shell.safeEcho_words
#print axioms Shell.safeEcho_prints
#print axioms Sql.sqlStr_backslash_mode
#print axioms Sql.sqlStr_standard_mode
#print axioms Sql.sqlLike_standard_mode
#print axioms Sql.sqlIdent_chars
#print axioms Sql.identChar_not_quote
#print axioms Sql.quoteOnly_standard_mode
#print axioms Sql.quoteOnly_backslash_mode_breaks
#print axioms RepoPath.safe_inside_posix
#print axioms RepoPath.safe_inside_windows
#print axioms Frontmatter.render_lines
#print axioms Frontmatter.oneLine_noLineTerm
#print axioms Frontmatter.json_noBreak
#print axioms Frontmatter.json_closed
