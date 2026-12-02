#!/usr/bin/env bash
# CI gate: no tracked file carries a committed conflict-marker line (hadron-server#5655; the
# same gate as hadron-cli#3446, whose approved shape this copies). In the CLI a merge resolved by
# hand once left one in help text, and build, test, lint and the help-inventory check all passed
# (cli#3257). Nothing in this repository's CI greps for one either.
#
# A marker line is one that STARTS with seven '<', '|' or '>' followed by a space (the
# label git writes), or consists of exactly seven '=' (a CRLF ending included). Every
# tracked text file of the work tree is read; binary and untracked files are not.
#
# The separator also matches a Markdown setext underline or a text rule of exactly
# seven '='. There is deliberately no exemption: write '# Title', or use another
# length. A conflict example in a document must be indented for the same reason.
#
# usage: check-conflict-markers.sh   (from anywhere inside the work tree)
# Exit 0: no marker line.
# Exit 1: at least one, each printed as path:line:text.
# Exit 2: the gate could not judge (not a git work tree, git grep failed). It never
#         passes by default.
set -euo pipefail
export LC_ALL=C

root=$(git rev-parse --show-toplevel) || {
  echo "check-conflict-markers: not inside a git work tree, so nothing was judged" >&2
  exit 2
}
cd "$root"

cr=$'\r'
rc=0
hits=$(git -c core.quotePath=false grep --no-color --no-textconv -I -n -E \
  -e '^<{7} ' -e '^\|{7} ' -e '^>{7} ' -e "^={7}${cr}?\$" -- .) || rc=$?

# git grep exits 0 (found), 1 (nothing found) and anything else on an error.
case $rc in
  1)
    echo "check-conflict-markers: no conflict-marker line in any tracked file."
    exit 0
    ;;
  0) ;;
  *)
    echo "check-conflict-markers: git grep failed (status $rc), so nothing was judged" >&2
    exit 2
    ;;
esac

# The text is file content a pull request controls: dropping CR keeps each finding on
# its own line, which starts with the path.
printf '%s\n' "$hits" | tr -d '\r' >&2
echo "check-conflict-markers: committed conflict-marker line(s) above (hadron-server#5655). Resolve the merge." >&2
echo "A line of exactly seven '=' that is not a marker (a setext underline, a rule) needs another form: '# Title', or another length." >&2
exit 1
