#!/usr/bin/env bash
# 相関図の登録申請（Issue）を、data.yaml の変更案（Pull Request）にする。
# .github/workflows/kbmap-requests.yml から呼ばれます。
#
# - 申請が作られた・編集された：その申請の変更案を作る（作り直す）
# - 申請が閉じられた：その申請の変更案を閉じる
# - data.yaml が更新された・手動で実行した：開いている申請の変更案を、最新の data.yaml をもとに作り直す
#   （先に別の変更案を取り込んでも、残りの変更案が食い違わないようにするため）
set -euo pipefail

BASE="${BASE_BRANCH:-main}"
LABEL="登録申請"
WORK="$(mktemp -d)"
EVENT="${GITHUB_EVENT_NAME:-workflow_dispatch}"

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
gh label create "$LABEL" --color 1f883d --description "相関図への登録申請" --force >/dev/null 2>&1 || true

branch_of() { echo "kbmap/request-$1"; }
open_pr_of() { gh pr list --state open --head "$(branch_of "$1")" --json number --jq '.[0].number // empty'; }

close_pr() {
  local n="$1" pr
  pr="$(open_pr_of "$n")"
  if [ -n "$pr" ]; then
    gh pr close "$pr" --comment "申請 #$n が閉じられたので、この変更案も閉じます。" >/dev/null || true
  fi
  git push -q origin --delete "$(branch_of "$n")" 2>/dev/null || true
}

process() {
  local n="$1" notify="$2" out="$WORK/$1" status pr url branch
  mkdir -p "$out"
  gh issue view "$n" --json number,title,body,author,state,labels,url > "$out/issue.json"
  git checkout -q "$BASE"
  git reset -q --hard "origin/$BASE"

  node scripts/apply-request.cjs "$out/issue.json" "$out"
  status="$(cat "$out/status")"
  if [ "$status" = "skip" ]; then return 0; fi
  if [ "$notify" = 1 ]; then gh issue edit "$n" --add-label "$LABEL" >/dev/null 2>&1 || true; fi

  if [ "$status" != "ok" ]; then
    # 読み取れない申請・変更のない申請：理由をコメントし、前に作った変更案があれば閉じる
    if [ "$notify" = 1 ]; then gh issue comment "$n" --body-file "$out/comment.md" >/dev/null; fi
    close_pr "$n"
    git checkout -q -- data.yaml 2>/dev/null || true
    return 0
  fi

  pr="$(open_pr_of "$n")"
  if [ "$notify" != 1 ] && [ -z "$pr" ]; then
    # まとめて作り直すときは、今ある変更案だけを更新する（管理者が閉じた変更案は復活させない）
    git checkout -q -- data.yaml
    return 0
  fi

  branch="$(branch_of "$n")"
  git checkout -q -B "$branch"
  git add data.yaml
  git commit -q -m "$(cat "$out/pr-title.txt")"
  git push -q -f origin "$branch"

  if [ -z "$pr" ]; then
    if ! url="$(gh pr create --base "$BASE" --head "$branch" --title "$(cat "$out/pr-title.txt")" --body-file "$out/pr-body.md" 2>"$out/pr-error.txt")"; then
      cat "$out/pr-error.txt" >&2
      echo "::error::変更案（Pull Request）を作れませんでした。リポジトリの Settings → Actions → General → Workflow permissions で「Allow GitHub Actions to create and approve pull requests」が有効か確認してください。"
      if [ "$notify" = 1 ]; then gh issue comment "$n" --body "申請は読み取れましたが、変更案を作れませんでした。管理者がリポジトリの設定を確認します。" >/dev/null || true; fi
      return 1
    fi
    if [ "$notify" = 1 ]; then gh issue comment "$n" --body "$(cat "$out/comment.md")"$'\n'"変更案：$url" >/dev/null; fi
  else
    gh pr edit "$pr" --title "$(cat "$out/pr-title.txt")" --body-file "$out/pr-body.md" >/dev/null
    if [ "$notify" = 1 ]; then gh issue comment "$n" --body-file "$out/comment-updated.md" >/dev/null; fi
  fi
  git checkout -q "$BASE"
}

git fetch -q origin "$BASE"

if [ "$EVENT" = "issues" ]; then
  ACTION="$(node -p "require(process.env.GITHUB_EVENT_PATH).action")"
  NUMBER="$(node -p "require(process.env.GITHUB_EVENT_PATH).issue.number")"
  if [ "$ACTION" = "closed" ]; then
    close_pr "$NUMBER"
    exit 0
  fi
  process "$NUMBER" 1
else
  failed=0
  for n in $(gh issue list --state open --label "$LABEL" --limit 200 --json number --jq '.[].number'); do
    process "$n" 0 || { echo "::warning::申請 #$n の変更案を作り直せませんでした"; failed=1; }
  done
  exit "$failed"
fi
