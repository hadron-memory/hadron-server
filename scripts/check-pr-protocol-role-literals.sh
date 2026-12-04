#!/usr/bin/env bash
# CI gate (hadron-server#4921, run as a script by #5804): the PR protocol names no team role. Who may link a defect or
# withdraw a verdict is the App's role list (appProtocolRoleList), never a role name in code, comments or refusal text.
#
# Coverage is ONE file, src/modules/proj/api/graphql/schema/resolvers.prProtocol.ts. A word (case-insensitive) of `coordinator` or
# `qa-engineer` in it fails the gate. Helpers and SDL descriptions are not covered.
#
# usage: check-pr-protocol-role-literals.sh   (from anywhere inside the work tree)
# Exit 0: no literal.
# Exit 1: at least one, each printed as path:line:text.
# Exit 2: the gate could not judge (not a git work tree, the file is not tracked or not readable, git grep failed). It never
#         passes by default: a file that moved would otherwise read as clean.
set -euo pipefail

FILE='src/modules/proj/api/graphql/schema/resolvers.prProtocol.ts'

root=$(git rev-parse --show-toplevel) || {
  echo "check-pr-protocol-role-literals: not inside a git work tree, so nothing was judged" >&2
  exit 2
}
cd "$root"

git ls-files --error-unmatch -- "$FILE" >/dev/null 2>&1 || {
  echo "check-pr-protocol-role-literals: $FILE is not a tracked file, so nothing was judged" >&2
  exit 2
}

# The index lists the file even where the work tree no longer holds it (an unstaged deletion, a sparse checkout), and
# git grep then reads nothing and answers "no match"; so does a directory standing where the file was, and so does a
# symlink (git grep does not follow one in the work tree, while -f and -r do). Judge only a regular, readable file that
# is not a link.
[ ! -L "$FILE" ] && [ -f "$FILE" ] && [ -r "$FILE" ] || {
  echo "check-pr-protocol-role-literals: $FILE is not a readable regular file (not a symlink) in the work tree, so nothing was judged" >&2
  exit 2
}

rc=0
hits=$(git grep -niP '\b(coordinator|qa-engineer)\b' -- "$FILE") || rc=$?

# git grep exits 0 (found), 1 (nothing found) and anything else on an error.
case $rc in
  1)
    echo 'OK — no team role literals in PR protocol.'
    exit 0
    ;;
  0) ;;
  *)
    echo "check-pr-protocol-role-literals: git grep failed (status $rc), so nothing was judged" >&2
    exit 2
    ;;
esac

printf '%s\n' "$hits" >&2
echo '::error::PR protocol must use App role lists, not team role names.' >&2
exit 1
