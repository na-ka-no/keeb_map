#!/usr/bin/env bash
# 相関図の登録申請（Issue）を、data.yaml の変更案（Pull Request）にする。
# .github/workflows/kbmap-requests.yml から呼ばれます。
#
# - 申請が作られた・編集された・閉じられた・開き直された：その申請の「今の状態」に合わせて、
#   変更案を作る・作り直す・閉じる（処理の順番が前後しても、最後は今の状態に合う）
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

# 申請 $1 の変更案を閉じて、ブランチを消す。$2 は変更案に残す理由
close_pr() {
  local n="$1" reason="$2" pr
  pr="$(open_pr_of "$n")" || return 1
  if [ -n "$pr" ]; then
    gh pr close "$pr" --comment "$reason" >/dev/null || return 1
  fi
  git push -q origin --delete "$(branch_of "$n")" 2>/dev/null || true
}

# 申請 $1 を処理する。$2 が 1 なら、申請者にコメントで知らせる。
# どこかで失敗したら 1 を返す。途中で失敗したときは、今ある変更案を閉じたりしない
# （一時的なエラーで、正しい変更案が消えないようにするため）
process() {
  local n="$1" notify="$2" out="$WORK/$1" state status pr url branch title
  mkdir -p "$out"
  gh issue view "$n" --json number,title,body,author,state,labels,url > "$out/issue.json" || return 1
  state="$(node -p 'require(process.argv[1]).state' "$out/issue.json")" || return 1
  if [ "$state" != "OPEN" ]; then
    close_pr "$n" "申請 #$n が閉じられたので、この変更案も閉じます。" || return 1
    return 0
  fi

  git checkout -q -f "$BASE" || return 1
  git reset -q --hard "origin/$BASE" || return 1
  node scripts/apply-request.cjs "$out/issue.json" "$out" || return 1
  status="$(cat "$out/status")" || return 1
  case "$status" in
    skip) return 0 ;;   # 申請フォームから作られた Issue ではない
    ok | error | nochange) ;;
    *) echo "::error::申請 #$n の読み取り結果が分かりません（$status）"; return 1 ;;
  esac
  if [ "$notify" = 1 ]; then gh issue edit "$n" --add-label "$LABEL" >/dev/null 2>&1 || true; fi

  if [ "$status" != "ok" ]; then
    # 読み取れない申請・変更のない申請：理由をコメントし、前に作った変更案があれば閉じる
    if [ "$notify" = 1 ]; then gh issue comment "$n" --body-file "$out/comment.md" >/dev/null || true; fi
    if [ "$status" = "error" ]; then
      close_pr "$n" "申請 #$n に直す点があるので、この変更案を閉じます。申請が直されると、変更案を作り直します。" || return 1
    else
      close_pr "$n" "申請 #$n の内容が今の相関図と同じになったので、この変更案を閉じます。" || return 1
    fi
    return 0
  fi

  pr="$(open_pr_of "$n")" || return 1
  if [ "$notify" != 1 ] && [ -z "$pr" ]; then
    # まとめて作り直すときは、今ある変更案だけを更新する（管理者が閉じた変更案は復活させない）
    return 0
  fi

  branch="$(branch_of "$n")"
  title="$(cat "$out/pr-title.txt")" || return 1
  git checkout -q -B "$branch" || return 1
  git add data.yaml || return 1
  git commit -q -m "$title" || return 1
  git push -q -f origin "$branch" || return 1

  if [ -z "$pr" ]; then
    if ! url="$(gh pr create --base "$BASE" --head "$branch" --title "$title" --body-file "$out/pr-body.md" 2>"$out/pr-error.txt")"; then
      cat "$out/pr-error.txt" >&2
      echo "::error::変更案（Pull Request）を作れませんでした。リポジトリの Settings → Actions → General → Workflow permissions で「Allow GitHub Actions to create and approve pull requests」が有効か確認してください。"
      if [ "$notify" = 1 ]; then gh issue comment "$n" --body "申請は読み取れましたが、変更案を作れませんでした。管理者がリポジトリの設定を確認します。" >/dev/null || true; fi
      return 1
    fi
    if [ "$notify" = 1 ]; then gh issue comment "$n" --body "$(cat "$out/comment.md")"$'\n'"変更案：$url" >/dev/null || true; fi
  else
    gh pr edit "$pr" --title "$title" --body-file "$out/pr-body.md" >/dev/null || return 1
    if [ "$notify" = 1 ]; then gh issue comment "$n" --body-file "$out/comment-updated.md" >/dev/null || true; fi
  fi
}

git fetch -q origin "$BASE"

if [ "$EVENT" = "issues" ]; then
  # 閉じられた・開き直されたも含めて、その申請の今の状態で処理する
  NUMBER="$(node -p 'require(process.env.GITHUB_EVENT_PATH).issue.number')"
  process "$NUMBER" 1 || exit 1
else
  numbers="$(gh issue list --state open --label "$LABEL" --limit 200 --json number --jq '.[].number')"
  failed=0
  for n in $numbers; do
    process "$n" 0 || { echo "::warning::申請 #$n の変更案を作り直せませんでした"; failed=1; }
  done
  exit "$failed"
fi
