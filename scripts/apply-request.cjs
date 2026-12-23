#!/usr/bin/env node
/*
 * 相関図の登録申請（GitHubのIssue）を読み取って、data.yaml に反映します。
 * GitHub Actions のワークフローから scripts/kbmap-requests.sh 経由で呼ばれます。
 *
 *   node scripts/apply-request.cjs <issue.json> <出力フォルダ>
 *
 * issue.json は `gh issue view <番号> --json number,title,body,author,state,labels,url` の出力です。
 * 出力フォルダには、結果（status）、変更案のタイトルと本文、Issueに付けるコメントを書き出します。
 * status が ok のときだけ data.yaml を書き換えます。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const DATA_PATH = path.join(ROOT, 'data.yaml');
const INDEX_PATH = path.join(ROOT, 'index.html');
const FORM_PATH = path.join(ROOT, '.github', 'ISSUE_TEMPLATE', 'request.yml');
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_LINES = 100;   // 「追加する関係」「削除する関係」の、1回の申請で書ける行数

// ---------- 読み込み ----------

// index.html の中にある共通処理（<script id="kbmap-core">）を読み込む。画面と同じ処理で data.yaml を扱うため
function loadCore(jsyaml, indexPath = INDEX_PATH) {
  const html = fs.readFileSync(indexPath, 'utf8');
  const m = html.match(/<script id="kbmap-core">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('index.html に <script id="kbmap-core"> が見つかりません');
  const ctx = { jsyaml };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(m[1], ctx, { filename: 'index.html (kbmap-core)' });
  if (!ctx.KBMapCore) throw new Error('kbmap-core を読み込めませんでした');
  return ctx.KBMapCore;
}

// 申請フォームの定義から「見出し → 欄のid」と、必須のチェック項目を取り出す
function loadForm(jsyaml, formPath = FORM_PATH) {
  const form = jsyaml.load(fs.readFileSync(formPath, 'utf8')) || {};
  const labelToId = new Map();
  const requiredChecks = [];
  let deleteLabel = '';
  for (const e of Array.isArray(form.body) ? form.body : []) {
    if (!e || !e.id || !e.attributes || e.attributes.label == null) continue;
    labelToId.set(String(e.attributes.label).trim(), e.id);
    if (e.type !== 'checkboxes') continue;
    for (const o of e.attributes.options || []) {
      if (o.required) requiredChecks.push({ id: e.id, label: String(o.label).trim() });
      if (e.id === 'delete_me' && !deleteLabel) deleteLabel = String(o.label).trim();
    }
  }
  return { labelToId, requiredChecks, deleteLabel };
}

// Issue の本文を「### 見出し」ごとに分けて、欄のidごとの回答にする
function parseIssueBody(body, labelToId) {
  const out = {};
  const parts = String(body || '').replace(/\r\n/g, '\n').split(/^###[ \t]+(.+?)[ \t]*$/m);
  for (let i = 1; i < parts.length; i += 2) {
    const id = labelToId.get(parts[i].trim());
    if (!id || Object.prototype.hasOwnProperty.call(out, id)) continue;
    let v = (parts[i + 1] || '').trim();
    if (v === '_No response_' || v === 'None') v = '';
    out[id] = v;
  }
  return out;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isChecked = (text, label) => new RegExp('^\\s*[-*]\\s*\\[[xX]\\]\\s*' + escapeRe(label) + '\\s*$', 'm').test(text || '');
// 選択肢が1つだけの欄（登録の削除）は、文言が変わっても読めるように、どれかにチェックがあれば選んだことにする
const anyChecked = (text) => /^\s*[-*]\s*\[[xX]\]/m.test(text || '');
const splitLines = (v) => String(v || '').split('\n').map((s) => s.trim()).filter((s) => s && !/^```/.test(s));

// GitHubで表示したときに、メンション（@名前）や書式にならないように、ユーザーが書いた文字はコード表記にする。
// 長すぎる文字はコメントに収まらなくなるので、途中で切る
const MD_MAX = 100;
const md = (s) => {
  const chars = Array.from(String(s ?? '').replace(/`/g, "'").replace(/[\r\n]+/g, ' '));
  return '`' + (chars.length > MD_MAX ? chars.slice(0, MD_MAX).join('') + '…' : chars.join('')) + '`';
};

function oneLine(v, max, label, errors) {
  const s = String(v || '').replace(/\s*\n\s*/g, ' ').trim();
  if (Array.from(s).length > max) errors.push(`「${label}」は${max}文字以内にしてください`);
  return s;
}

// ---------- アイコン ----------

function findImageUrl(text) {
  const t = String(text || '');
  const m = t.match(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/) || t.match(/<img[^>]+src=["'](https?:\/\/[^"']+)["']/i) || t.match(/(https?:\/\/[^\s<>"')]+)/);
  return m ? m[1] : '';
}
function isGitHubAttachment(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return false;
    return (u.hostname === 'github.com' && u.pathname.startsWith('/user-attachments/')) || /(^|\.)githubusercontent\.com$/.test(u.hostname);
  } catch (e) {
    return false;
  }
}
// 画像を中央で正方形に切り抜き、96px の JPEG（data URL）にする。画面の「画像を選ぶ」と同じ形
async function toIconDataUrl(buf) {
  const sharp = require('sharp');
  const out = await sharp(buf, { failOn: 'none', limitInputPixels: 40e6 })
    .rotate()
    .resize(96, 96, { fit: 'cover', position: 'centre' })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 85 })
    .toBuffer();
  return 'data:image/jpeg;base64,' + out.toString('base64');
}
async function fetchIconFromGitHub(url, token) {
  if (!isGitHubAttachment(url)) throw new Error('GitHubに添付された画像ではありません');
  const get = (withAuth) => fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30000), headers: withAuth && token ? { Authorization: `Bearer ${token}` } : {} });
  let res = await get(true);
  if (!res.ok) res = await get(false);
  if (!res.ok) throw new Error(`画像を取得できませんでした（HTTP ${res.status}）`);
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (!type.startsWith('image/') || type.includes('svg')) throw new Error('添付されたファイルが、使える画像（PNG・JPEGなど）ではありません');
  if (Number(res.headers.get('content-length') || 0) > MAX_IMAGE_BYTES) throw new Error('画像が大きすぎます（10MBまで）');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('画像が大きすぎます（10MBまで）');
  return toIconDataUrl(buf);
}

// ---------- 本人確認の手がかり ----------

// GitHubのプロフィールに載っているXのアカウントを調べる（本人以外も書けるので、あくまで手がかり）
async function lookupLinkedX(login, token, core) {
  if (!login) return null;
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'kbmap-requests' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const found = new Set();
  try {
    const u = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, { headers, signal: AbortSignal.timeout(10000) });
    if (u.ok) {
      const t = core.parseX((await u.json()).twitter_username || '');
      if (t) found.add(t.toLowerCase());
    }
    const s = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}/social_accounts`, { headers, signal: AbortSignal.timeout(10000) });
    if (s.ok) {
      for (const a of await s.json()) {
        const t = core.parseX((a && a.url) || '');
        if (t) found.add(t.toLowerCase());
      }
    }
  } catch (e) {
    return null;
  }
  return [...found];
}

// ---------- 申請の中身 ----------

const refIsSelf = (ref, self, core) => {
  const r = String(ref).replace(/^[@＠]/, '').trim().toLowerCase();
  return r === core.xOf(self).toLowerCase() || r === self.id.toLowerCase();
};

// 「関係」の1行（読み取り済み）を、data.yaml の relations の1件にする
function toRelation(p, self, data, T, core) {
  const aSelf = core.isSelfWord(p.a) || refIsSelf(p.a, self, core);
  const bSelf = core.isSelfWord(p.b) || refIsSelf(p.b, self, core);
  if (aSelf && bSelf) return { error: '自分どうしはつなげません' };
  if (!aSelf && !bSelf) return { error: '「自分」が入っていない関係は申請できません。どちらかを「自分」にしてください' };
  const otherRef = aSelf ? p.b : p.a;
  const other = core.findPersonByRef(data, otherRef);
  if (!other) return { skip: `${md(otherRef)} はまだ相関図に登録されていないので、追加しませんでした` };
  if (other.id === self.id) return { error: '自分どうしはつなげません' };
  const preset = T.map.get(p.type);
  let from, to;
  if (p.dir === 'none') {
    if (preset && preset.directed) return { error: `「${p.type}」は向きのある関係なので、「→」で向きを書いてください` };
    from = self.id; to = other.id;
  } else {
    const A = aSelf ? self.id : other.id, B = aSelf ? other.id : self.id;
    [from, to] = p.dir === 'fwd' ? [A, B] : [B, A];
  }
  const rel = { from, to, type: p.type };
  if (!preset && p.dir !== 'none') rel.directed = true;   // 候補にない種類は、矢印で書いたときだけ向きありにする
  if (p.note) rel.note = p.note;
  return { rel };
}

function relationSentence(r, data, T, core) {
  const name = (id) => md((data.people.find((p) => p.id === id) || { name: id }).name);
  const t = T.typeInfo(r.type);
  let s;
  if (T.isDirected(r)) s = core.hasSlots(t.description) ? core.fillTemplate(t.description, name(r.from), name(r.to)).join('') : `${name(r.from)} → ${name(r.to)}`;
  else s = `${name(r.from)} と ${name(r.to)}`;
  return `${s}（${md(r.type)}${r.note ? `、メモ ${md(r.note)}` : ''}）`;
}

async function processIssue({ issue, data: original, core, form, fetchIcon, lookupLinkedX: lookup }) {
  const data = core.clone(original);
  const T = core.typeTools(data.relationTypes);
  const f = parseIssueBody(issue.body, form.labelToId);
  const res = { status: 'skip', errors: [], notes: [], changes: [], data: null, identity: null, x: '', name: '' };
  if (!Object.prototype.hasOwnProperty.call(f, 'x')) return res;   // 申請フォームから作られた Issue ではない
  if (String(issue.state || '').toUpperCase() === 'CLOSED') return res;
  const fail = () => { res.status = 'error'; return res; };

  for (const c of form.requiredChecks) if (!isChecked(f[c.id], c.label)) res.errors.push(`「${c.label}」にチェックが入っていません`);
  const x = core.parseX(f.x);
  if (!x) res.errors.push('XのIDが読み取れません。英数字と _ の15文字以内で書いてください');
  res.x = x || '';
  const name = oneLine(f.name, 40, '表示名', res.errors);
  const note = oneLine(f.note, 80, 'ひとこと', res.errors);
  let self = x ? data.people.find((p) => core.xOf(p).toLowerCase() === x.toLowerCase()) || null : null;

  // 登録の削除
  if (form.deleteLabel && anyChecked(f.delete_me)) {
    if (x && !self) res.errors.push('このXのIDの人はまだ登録されていないので、削除できません');
    if (res.errors.length) return fail();
    const count = data.relations.filter((r) => r.from === self.id || r.to === self.id).length;
    const evCount = Object.keys(core.eventsOf(self)).length;
    data.people = data.people.filter((p) => p.id !== self.id);
    data.relations = data.relations.filter((r) => r.from !== self.id && r.to !== self.id);
    res.changes.push(`登録を削除：${md(self.name)}（この人の関係${count}件${evCount ? `と、イベントへの参加${evCount}件` : ''}もあわせて削除）`);
    res.name = self.name;
  } else {
    if (!self && x && !name) res.errors.push('初めての登録では「表示名」が必要です');
    const read = (text, label) => {
      const lines = splitLines(text);
      if (lines.length > MAX_LINES) { res.errors.push(`「${label}」は、一度に${MAX_LINES}行までにしてください（今は${lines.length}行）`); return []; }
      return lines;
    };
    const parse = (text, label) => read(text, label).map((line, i) => {
      const p = core.parseRelationLine(line);
      if (p && p.error) res.errors.push(`「${label}」の${i + 1}行目 ${md(line)}：${p.error}`);
      return p && !p.error ? { line, p } : null;
    }).filter(Boolean);
    const adds = parse(f.relations, '追加する関係');
    const removes = parse(f.remove_relations, '削除する関係');
    const joinsReq = read(f.events, '参加するイベント').map((line, i) => {
      const p = core.parseEventLine(line);
      if (p && p.error) res.errors.push(`「参加するイベント」の${i + 1}行目 ${md(line)}：${p.error}`);
      return p && !p.error ? { line, p } : null;
    }).filter(Boolean);
    // やめるイベントは id だけ見る（「id ： 出展」のように書かれていても読む）
    const leavesReq = read(f.leave_events, '参加をやめるイベント')
      .map((line) => ({ line, ref: line.replace(/^\s*(?:[-*・]\s+|\d+[.)．]\s*)/, '').split(/[：:（(]/)[0].trim() }))
      .filter((v) => v.ref && v.ref !== '_No response_');
    if (res.errors.length) return fail();

    if (!self) {
      self = { id: core.makeId(data, x), name, x };
      if (note) self.note = note;
      data.people.push(self);
      res.changes.push(`人を追加：${md(name)}（X ${md(x)}）${note ? `、ひとこと ${md(note)}` : ''}`);
    } else {
      if (name && name !== self.name) { res.changes.push(`表示名を変更：${md(self.name)} → ${md(name)}`); self.name = name; }
      if (note && note !== (self.note || '')) { res.changes.push(`ひとことを変更：${md(note)}`); self.note = note; }
    }
    res.name = self.name;

    const iconUrl = findImageUrl(f.icon);
    if (iconUrl && isGitHubAttachment(iconUrl)) {
      try {
        self.icon = await fetchIcon(iconUrl);
        res.changes.push('アイコンを登録（添付された画像を96pxに縮小）');
      } catch (e) {
        res.notes.push(`アイコン画像を取り込めませんでした（${e.message}）。管理者があとで登録してください`);
      }
    } else if (iconUrl && /^https:\/\//i.test(iconUrl) && core.safeIcon(iconUrl)) {
      self.icon = iconUrl;
      res.changes.push(`アイコンを登録（外部の画像URL：${md(new URL(iconUrl).hostname)}）`);
    } else if (f.icon && f.icon.trim()) {
      res.notes.push('「アイコン画像」の欄から画像を見つけられませんでした');
    }

    for (const { line, p } of adds) {
      const r = toRelation(p, self, data, T, core);
      if (r.error) { res.errors.push(`「追加する関係」${md(line)}：${r.error}`); continue; }
      if (r.skip) { res.notes.push(r.skip); continue; }
      const k = T.relKey(r.rel);
      if (data.relations.some((q) => T.relKey(q) === k)) { res.notes.push(`${md(line)} はすでに登録されています`); continue; }
      data.relations.push(r.rel);
      res.changes.push(`関係を追加：${relationSentence(r.rel, data, T, core)}`);
    }
    for (const { line, p } of removes) {
      const r = toRelation(p, self, data, T, core);
      if (r.error || r.skip) { res.notes.push(`「削除する関係」${md(line)}：${r.error || r.skip}`); continue; }
      const k = T.relKey(r.rel);
      const found = data.relations.filter((q) => T.relKey(q) === k);
      if (!found.length) { res.notes.push(`「削除する関係」${md(line)} は見つかりませんでした`); continue; }
      data.relations = data.relations.filter((q) => T.relKey(q) !== k);
      res.changes.push(`関係を削除：${relationSentence(found[0], data, T, core)}`);
    }
    for (const { line, p } of joinsReq) {
      const e = core.findEvent(data, p.ref);
      if (!e) { res.notes.push(`「参加するイベント」${md(line)}：このイベントは相関図にありません。イベントのIDを確かめてください`); continue; }
      const cur = core.eventsOf(self)[e.id];
      if (cur === p.role) { res.notes.push(`${md(e.name)} には、すでに「${p.role}」で参加しています`); continue; }
      self.events = { ...core.eventsOf(self), [e.id]: p.role };
      res.changes.push(cur ? `参加のしかたを変更：${md(e.name)}（${md(cur)} → ${md(p.role)}）` : `イベントに参加：${md(e.name)}（${md(p.role)}）`);
    }
    for (const { line, ref } of leavesReq) {
      const e = core.findEvent(data, ref);
      const id = e ? e.id : ref;   // なくなったイベントへの参加も取り消せるように、id そのものでも探す
      const ev = core.eventsOf(self);
      if (!Object.prototype.hasOwnProperty.call(ev, id)) { res.notes.push(`「参加をやめるイベント」${md(line)}：参加の登録が見つかりませんでした`); continue; }
      const rest = { ...ev };
      delete rest[id];
      if (Object.keys(rest).length) self.events = rest; else delete self.events;
      res.changes.push(`イベントの参加を取り消し：${md(e ? e.name : id)}`);
    }
    if (res.errors.length) return fail();
  }

  const login = (issue.author && issue.author.login) || '';
  let linked = null;
  try { linked = await lookup(login); } catch (e) { linked = null; }
  res.identity = { login, linked, match: Array.isArray(linked) ? linked.includes(res.x.toLowerCase()) : null };

  if (!res.changes.length) { res.status = 'nochange'; return res; }
  res.data = data;
  res.status = 'ok';
  return res;
}

// ---------- 変更案とコメントの文章 ----------

function renderTexts(issue, res) {
  const n = issue.number;
  const list = (arr) => arr.map((s) => `- ${s}`).join('\n');
  const texts = {};
  const notes = res.notes.length ? `\n\n反映しなかったもの：\n${list(res.notes)}` : '';
  if (res.status === 'error') {
    texts['comment.md'] = `申請をそのままでは反映できませんでした。次の点を直して、この申請を編集してください（編集すると、自動でもう一度読み取ります）。\n\n${list(res.errors)}${notes}\n`;
    return texts;
  }
  if (res.status === 'nochange') {
    texts['comment.md'] = `反映する変更がありませんでした（すでに反映されているか、今の相関図と同じ内容です）。${notes}\n`;
    return texts;
  }
  if (res.status !== 'ok') return texts;

  const id = res.identity || {};
  let who;
  if (id.match === true) who = `GitHubのプロフィールに、同じXのアカウント（${md(res.x)}）が載っています。ただしプロフィールには誰でも書けるので、これだけで本人とは言い切れません。`;
  else if (Array.isArray(id.linked) && id.linked.length) who = `注意：GitHubのプロフィールに載っているXのアカウント（${id.linked.map(md).join('、')}）は、申請されたXのIDと違います。XのDMなどで本人に確かめてください。`;
  else who = 'GitHubのプロフィールからは、Xのアカウントを確かめられませんでした。必要なら、XのDMなどで本人に確かめてください。';

  texts['pr-title.txt'] = `登録申請 #${n}：${String(res.name || res.x).replace(/[\r\n@]/g, ' ').slice(0, 60)}`;
  texts['pr-body.md'] = [
    `申請 #${n} を data.yaml に反映する変更案です。中身を確かめて、問題なければ取り込んで（Merge して）ください。取り込むと相関図に反映されます（反映まで最大10分ほどかかります）。`,
    '',
    '### 本人確認の手がかり',
    `- 申請したGitHubアカウント：${md(id.login || '不明')}`,
    `- 申請されたXのID：${md(res.x)}`,
    `- ${who}`,
    '',
    '### 変更内容',
    list(res.changes),
    ...(res.notes.length ? ['', '### 反映しなかったもの', list(res.notes)] : []),
    '',
    `Closes #${n}`,
    '',
  ].join('\n');
  texts['comment.md'] = `変更案を作りました。管理者が確認して取り込むと、相関図に反映されます。${notes}\n`;
  texts['comment-updated.md'] = `申請の内容が変わったので、変更案を作り直しました。${notes}\n`;
  return texts;
}

// ---------- 実行 ----------

async function main() {
  const [issuePath, outDir] = process.argv.slice(2);
  if (!issuePath || !outDir) {
    console.error('使い方: node scripts/apply-request.cjs <issue.json> <出力フォルダ>');
    process.exit(2);
  }
  const jsyaml = require('js-yaml');
  const core = loadCore(jsyaml);
  const form = loadForm(jsyaml);
  const issue = JSON.parse(fs.readFileSync(issuePath, 'utf8'));
  const { data } = core.normalizeData(jsyaml.load(fs.readFileSync(DATA_PATH, 'utf8')));
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  const res = await processIssue({
    issue, data, core, form,
    fetchIcon: (url) => fetchIconFromGitHub(url, token),
    lookupLinkedX: (login) => lookupLinkedX(login, token, core),
  });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'status'), res.status);
  for (const [name, text] of Object.entries(renderTexts(issue, res))) fs.writeFileSync(path.join(outDir, name), text);
  if (res.status === 'ok') fs.writeFileSync(DATA_PATH, core.toYaml(res.data));
  console.log(`申請 #${issue.number}: ${res.status}${res.errors.length ? '（' + res.errors.length + '件の問題）' : ''}`);
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { loadCore, loadForm, parseIssueBody, processIssue, renderTexts, toIconDataUrl, isGitHubAttachment, findImageUrl, toRelation };
