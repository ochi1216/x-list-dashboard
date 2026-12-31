// x-llm-jobs (verify_jwt=true で配備)。PC の Codex ワーカー専用の受け口(設計 v1.1 / M1)。
// PC は問題文を受け取り(claim)、Codex に渡し、出力をそのまま返す(submit)だけ。問題文・検査・書き戻しはここで行う。
//   claim   : 投稿を仮押さえし、ランダムな ID つきの問題文を返す(投稿 ID・本文以外の列は渡さない)
//   submit  : Codex の出力を検査し、自分の仮押さえが有効な投稿だけに書き戻す
//   release : ワーカーの終了時に、残った仮押さえを手放して Gemini に渡す
//   report  : Codex の停止・枠超え・予備への切り替えを ops_event に記録する(ntfy は notify_ops が送る)
//   status  : 今の設定(経路・まとめの件数)を返す
//   refresh_digest : 要約を書き終えたあとに「前回取得分」の見出しを作り直す(v1.7.1)
// 認証は PC 専用の秘密(xd_pipeline_secret_pc)だけ。秘密の無い呼び出しは pipeline_auth_mode に関係なく 401。
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { checkPipelineAuth } from "./_auth.ts";
import { classifyForScoring, findEarlierDuplicate, PROMPT_VERSION, saveDupKey } from "./_scoring.ts";
import { createBudget, jsonResponse } from "./_util.ts";
import {
  buildScoreJobPrompt, buildSumJobPrompt, checkScoreItem, checkSumItem, clampBatch, codexModelLabel, DIGEST_LIST_NAME,
  digestRefreshDecision,
  CODEX_SCORE_BATCH_PROMPT_VERSION, CODEX_SCORE_PROMPT_VERSION, CODEX_SUM_BATCH_PROMPT_VERSION, CODEX_SUM_PROMPT_VERSION,
  matchItems, MAX_ATTEMPTS_CODEX, metricNum, newRids, parseBoostInterests, parseCodexText, planScoreJobs, planSumJobs, REPORT_KINDS,
  sumRoute, validWorkerId,
  buildThemeJobPrompt, CODEX_THEME_PROMPT_VERSION, planThemeJobs, themeAnswers, THEME_BATCH, THEME_DAYS,
  THEME_MAX_CLAIM, THEME_MAX_TRIES, THEME_RETRY_MINUTES,
} from "./_codex_jobs.ts";

const FN = "x-llm-jobs";
const TIME_BUDGET_MS = 80_000; // claim の前処理(重複の判定)と submit の書き戻しに着手してよい期限
const MAX_JOBS = 8;
const MAX_CLAIM_POSTS = 80;
const CFG_KEYS = [
  "kill_switch", "llm_backend_x", "score_enabled", "interest_profile", "cap_opinion",
  "codex_score_batch", "codex_sum_batch", "codex_lease_minutes", "llm_grace_minutes", "theme_enabled",
  "codex_boost_interests",
];

type Task = "sum" | "score";
// deno-lint-ignore no-explicit-any
type Db = any;

function cfgMap(rows: { key: string; value: unknown }[] | null): Map<string, unknown> {
  const m = new Map<string, unknown>();
  for (const r of rows ?? []) m.set(r.key, r.value);
  return m;
}

function sanitizeDetail(v: unknown, max = 200): string {
  return String(v ?? "")
    .replace(/AIza[0-9A-Za-z_\-]{10,}/g, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9_\-]{10,}/g, "[redacted]")
    .replace(/eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-.]+/g, "[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, max);
}

Deno.serve(async (req: Request) => {
  const supabase: Db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

  const auth = await checkPipelineAuth(req, { db: supabase, mode: "enforce", allow: ["pc"], fn: FN });
  if (!auth.ok) return jsonResponse({ ok: false, error: "unauthorized" }, 401);

  let body: Record<string, unknown>;
  try {
    const b = await req.json();
    body = b && typeof b === "object" && !Array.isArray(b) ? b : {};
  } catch {
    body = {};
  }
  const action = body.action;

  try {
    const { data: cfgRows, error: cfgError } = await supabase.from("tuning_config").select("key,value").in("key", CFG_KEYS);
    if (cfgError) return jsonResponse({ ok: false, error: "config_unavailable" }, 500);
    const cfg = cfgMap(cfgRows);
    const backend = typeof cfg.get("llm_backend_x") === "string" ? String(cfg.get("llm_backend_x")) : "gemini";
    const killSwitch = cfg.get("kill_switch") === true;
    const scoreEnabled = cfg.get("score_enabled") !== false;
    const prof = (cfg.get("interest_profile") ?? {}) as Record<string, unknown>;
    const profileText = typeof prof.text === "string" ? prof.text.trim() : "";
    const profileVersion = typeof prof.version === "number" ? prof.version : null;
    const capOpinion = cfg.get("cap_opinion") === true;
    const themeEnabled = cfg.get("theme_enabled") === true;
    const boostInterests = parseBoostInterests(cfg.get("codex_boost_interests"));
    const scoreBatch = clampBatch(cfg.get("codex_score_batch"), 10);
    const sumBatch = clampBatch(cfg.get("codex_sum_batch"), 1);
    const leaseMinutes = Math.max(5, Math.min(60, Math.round(Number(cfg.get("codex_lease_minutes") ?? 20)) || 20));

    if (action === "status") {
      return jsonResponse({
        ok: true, backend, kill_switch: killSwitch, score_enabled: scoreEnabled, has_profile: !!profileText,
        score_batch: scoreBatch, sum_batch: sumBatch, lease_minutes: leaseMinutes,
        grace_minutes: Number(cfg.get("llm_grace_minutes") ?? 60), theme_enabled: themeEnabled,
      });
    }

    const worker = body.worker;
    if (!validWorkerId(worker)) return jsonResponse({ ok: false, error: "bad_worker" }, 400);

    // ---------- report ----------
    if (action === "report") {
      const kind = typeof body.kind === "string" ? body.kind : "";
      const msg = REPORT_KINDS[kind];
      if (!msg) return jsonResponse({ ok: false, error: "bad_kind" }, 400);
      await supabase.rpc("ops_event", {
        p_level: "warn", p_kind: kind, p_message: msg,
        p_data: { detail: sanitizeDetail(body.detail), worker }, p_dedupe_minutes: 360,
      });
      return jsonResponse({ ok: true });
    }

    // ---------- release ----------
    if (action === "release") {
      const out = await releaseOwner(supabase, worker);
      return jsonResponse({ ok: true, ...out });
    }

    // ---------- refresh_digest(v1.7.1) ----------
    // ワーカーが要約を書き終えたあとに呼ぶ。最新の取得分に、今の見出しより新しい要約があるときだけ、
    // generate-digest-summary の last_run を cron の秘密で呼び直す(取得の手順7は要約が付く前に作るため)。
    if (action === "refresh_digest") {
      if (killSwitch) return jsonResponse({ ok: true, skipped: "kill_switch" });
      const out = await refreshDigest(supabase);
      return jsonResponse(out.body, out.status);
    }

    // ---------- claim ----------
    if (action === "claim") {
      const task = body.task;
      if (task !== "sum" && task !== "score" && task !== "theme") return jsonResponse({ ok: false, error: "bad_task" }, 400);
      if (killSwitch) return jsonResponse({ ok: true, jobs: [], reason: "kill_switch" });
      if (backend !== "codex_first" && backend !== "codex_only") return jsonResponse({ ok: true, jobs: [], reason: "backend_gemini" });
      if (task === "score" && !scoreEnabled) return jsonResponse({ ok: true, jobs: [], reason: "score_disabled" });
      if (task === "score" && !profileText) return jsonResponse({ ok: true, jobs: [], reason: "no_profile" });
      if (task === "theme" && !themeEnabled) return jsonResponse({ ok: true, jobs: [], reason: "theme_disabled" });

      const maxJobs = Math.max(1, Math.min(MAX_JOBS, Math.round(Number(body.max_jobs ?? 4)) || 4));
      const batch = task === "score" ? scoreBatch : sumBatch;
      const budget = createBudget(TIME_BUDGET_MS);

      // 古い open の記録(仮押さえ切れから1時間)を片付ける
      await supabase.from("llm_jobs").update({ status: "released", error: "lease_expired" })
        .eq("status", "open").lt("lease_until", new Date(Date.now() - 3600_000).toISOString());

      if (task === "theme") return await claimTheme(supabase, worker, maxJobs, leaseMinutes);

      const lk = await supabase.rpc("llm_claim", {
        p_task: task, p_owner: worker, p_limit: Math.min(MAX_CLAIM_POSTS, batch * maxJobs), p_lease_minutes: leaseMinutes,
      });
      if (lk.error) return jsonResponse({ ok: false, error: "claim_failed" }, 500);
      // x_posts.id は本番では uuid。文字列のまま扱う(数値に変換しない)
      const ids = ((lk.data ?? []) as { id: unknown }[]).map((r) => String(r.id ?? "")).filter((s) => s !== "");
      if (ids.length === 0) return jsonResponse({ ok: true, jobs: [], reason: "empty" });

      const cols = task === "score"
        ? "id,post_url,author_handle,content,summary,image_urls,posted_at,fetched_at,dup_key"
        : "id,post_url,author_handle,author_name,content,image_urls";
      const { data: rows, error: rowsErr } = await supabase.from("x_posts").select(cols).in("id", ids);
      if (rowsErr) {
        await unlease(supabase, worker, ids);
        return jsonResponse({ ok: false, error: "read_failed" }, 500);
      }
      // deno-lint-ignore no-explicit-any
      const posts = (rows ?? []) as any[];

      const toGemini: string[] = []; // Codex に回さない(Gemini 側が処理する)
      const leftover: string[] = []; // 時間切れで手を付けなかった(仮押さえだけ外す)
      // deno-lint-ignore no-explicit-any
      const forCodex: any[] = [];
      if (task === "score") {
        for (const p of posts) {
          if (budget.expired()) { leftover.push(String(p.id)); continue; }
          const k = await saveDupKey(supabase, p);
          const dup = await findEarlierDuplicate(supabase, p, k);
          // 重複・本文なし・短文はルールで決まる(LLM を使わない)。score-x-posts に任せる
          if (classifyForScoring(p, dup) === "llm") forCodex.push(p); else toGemini.push(String(p.id));
        }
      } else {
        for (const p of posts) {
          if (sumRoute(p) === "gemini") toGemini.push(String(p.id)); else forCodex.push(p);
        }
      }
      if (toGemini.length) await releaseIds(supabase, worker, task, toGemini);
      if (leftover.length) await unlease(supabase, worker, leftover);

      const groups = task === "score" ? planScoreJobs(forCodex, batch) : planSumJobs(forCodex, batch);
      const leaseUntil = new Date(Date.now() + leaseMinutes * 60_000).toISOString();
      const jobs: { job_id: string; task: Task; n: number; prompt: string }[] = [];
      for (const g of groups) {
        const rids = newRids(g.length);
        const prompt = task === "score" ? buildScoreJobPrompt(profileText, g, rids) : buildSumJobPrompt(g, rids);
        const promptVersion = task === "score"
          ? (g.length > 1 ? CODEX_SCORE_BATCH_PROMPT_VERSION : CODEX_SCORE_PROMPT_VERSION)
          : (g.length > 1 ? CODEX_SUM_BATCH_PROMPT_VERSION : CODEX_SUM_PROMPT_VERSION);
        const jobId = crypto.randomUUID();
        const { error } = await supabase.from("llm_jobs").insert({
          job_id: jobId, task, worker, lease_until: leaseUntil, status: "open", prompt_version: promptVersion,
          items: g.map((p, i) => ({ rid: rids[i], post_id: String(p.id) })),
        });
        if (error) {
          await unlease(supabase, worker, g.map((p) => String(p.id)));
          continue;
        }
        jobs.push({ job_id: jobId, task, n: g.length, prompt });
      }
      return jsonResponse({ ok: true, jobs, to_gemini: toGemini.length, deferred: leftover.length, lease_until: leaseUntil });
    }

    // ---------- submit ----------
    if (action === "submit") {
      const jobId = typeof body.job_id === "string" ? body.job_id : "";
      const { data: jobRows } = await supabase.from("llm_jobs").select("job_id,task,worker,status,items,prompt_version")
        .eq("job_id", jobId).eq("worker", worker).eq("status", "open").limit(1);
      const job = (jobRows ?? [])[0] as
        | { job_id: string; task: Task | "theme"; items: { rid: string; post_id: string }[]; prompt_version: string | null }
        | undefined;
      if (!job) return jsonResponse({ ok: false, error: "job_not_found" }, 404);
      const items = Array.isArray(job.items) ? job.items : [];
      const metrics = {
        model: codexModelLabel(body.model).slice(6),
        sec: metricNum(body.sec, 3600),
        tokens_in: metricNum(body.tokens_in, 1e7),
        tokens_out: metricNum(body.tokens_out, 1e7),
        tokens_cached: metricNum(body.tokens_cached, 1e7),
        submitted_at: new Date().toISOString(),
      };
      const postIds = items.map((it) => String(it.post_id));

      if (job.task === "theme") return await submitTheme(supabase, job.job_id, items, body, metrics);
      const task: Task = job.task;

      const failAll = async (status: "failed" | "rejected", why: string) => {
        const n = await countFailure(supabase, worker, task, postIds);
        await supabase.from("llm_jobs").update({ ...metrics, status, ok_count: 0, fail_count: items.length, error: why })
          .eq("job_id", job.job_id);
        return jsonResponse({ ok: true, written: 0, failed: items.length, stale: 0, to_gemini: n, status, reason: why });
      };
      if (body.ok !== true) return await failAll("failed", sanitizeDetail(body.error, 120) || "worker_error");

      const parsed = parseCodexText(body.text);
      if (parsed === null) return await failAll("rejected", "json");
      const matched = matchItems(parsed, items.map((it) => it.rid));
      if (!matched) return await failAll("rejected", "id_mismatch");

      const cols = task === "score"
        ? "id,post_url,content,summary,image_urls,score_attempts,score_state,llm_lease_owner,llm_lease_until"
        : "id,post_url,gist,llm_lease_owner,llm_lease_until";
      const { data: rows, error: rowsErr } = await supabase.from("x_posts").select(cols).in("id", postIds);
      if (rowsErr) return jsonResponse({ ok: false, error: "read_failed" }, 500);
      // deno-lint-ignore no-explicit-any
      const byId = new Map<string, any>(((rows ?? []) as any[]).map((r) => [String(r.id), r]));

      const label = codexModelLabel(body.model);
      const budget = createBudget(TIME_BUDGET_MS);
      let written = 0, stale = 0;
      const bad: string[] = [];
      for (const it of items) {
        const p = byId.get(String(it.post_id));
        const nowIso = new Date().toISOString();
        if (!p || p.llm_lease_owner !== worker || !p.llm_lease_until || Date.parse(p.llm_lease_until) <= Date.now()
          || (task === "score" ? p.score_state !== null : p.gist !== null) || budget.expired()) {
          stale++;
          continue;
        }
        if (task === "score") {
          const r = checkScoreItem(matched.get(it.rid), p, capOpinion, boostInterests);
          if (!r) { bad.push(String(p.id)); continue; }
          const { data: up, error } = await supabase.from("x_posts").update({
            score: r.score, score_raw: r.raw, score_kind: r.kind, score_reason: r.reason, cap_reason: r.capReason,
            interest: r.interest, score_state: "scored", scored_model: label, scored_at: nowIso,
            profile_version: profileVersion, score_attempts: (p.score_attempts ?? 0) + 1,
            llm_lease_until: null, llm_lease_owner: null,
          }).eq("id", p.id).is("score_state", null).eq("llm_lease_owner", worker).gt("llm_lease_until", nowIso).select("id");
          if (error || !up || up.length === 0) { stale++; continue; }
          written++;
          await supabase.from("score_runs").insert({
            post_url: p.post_url, purpose: "score", attempt: 1, model: label, profile_version: profileVersion,
            prompt_version: `${PROMPT_VERSION}/${job.prompt_version ?? CODEX_SCORE_PROMPT_VERSION}`, score_raw: r.raw,
            kind: r.kind, interest: r.interest, reason: r.reason, evidence: r.evidence, usage_id: null,
          });
        } else {
          const r = checkSumItem(matched.get(it.rid));
          if (!r) { bad.push(String(p.id)); continue; }
          const { data: up, error } = await supabase.from("x_posts").update({
            gist: r.gist, summary: r.summary, summarized_at: nowIso, llm_lease_until: null, llm_lease_owner: null,
          }).eq("id", p.id).is("gist", null).eq("llm_lease_owner", worker).gt("llm_lease_until", nowIso).select("id");
          if (error || !up || up.length === 0) { stale++; continue; }
          written++;
        }
      }
      const toGemini = bad.length ? await countFailure(supabase, worker, task, bad) : 0;
      const status = written === items.length ? "done" : written > 0 ? "partial" : "failed";
      await supabase.from("llm_jobs").update({
        ...metrics, status, ok_count: written, fail_count: items.length - written,
        error: bad.length || stale ? `bad=${bad.length} stale=${stale}` : null,
      }).eq("job_id", job.job_id);
      return jsonResponse({ ok: true, written, failed: bad.length, stale, to_gemini: toGemini, status });
    }

    return jsonResponse({ ok: false, error: "bad_action" }, 400);
  } catch (e) {
    console.error(`${FN} failed:`, sanitizeDetail((e as Error)?.message));
    return jsonResponse({ ok: false, error: "internal" }, 500);
  }
});

// ---------- 大項目の色分け(v1.8.0) ----------
// 要約・採点と違い、Gemini の予備は無いので仮押さえの列は使わない。待ち時刻(theme_after)と回数(theme_tries)だけで管理する。
async function claimTheme(db: Db, worker: string, maxJobs: number, leaseMinutes: number): Promise<Response> {
  const now = Date.now();
  const { data: rows, error } = await db.from("x_posts").select("id,speech_title,gist,summary,content")
    .is("theme", null).lt("theme_tries", THEME_MAX_TRIES)
    .or(`theme_after.is.null,theme_after.lt.${new Date(now).toISOString()}`)
    .in("listen_tier", ["listen", "skim"]).not("is_read", "is", true).not("gist", "is", null)
    .gte("fetched_at", new Date(now - THEME_DAYS * 86_400_000).toISOString())
    .order("fetched_at", { ascending: false }).limit(Math.min(THEME_MAX_CLAIM, THEME_BATCH * maxJobs));
  if (error) return jsonResponse({ ok: false, error: "claim_failed" }, 500);
  // deno-lint-ignore no-explicit-any
  const posts = (rows ?? []) as any[];
  if (posts.length === 0) return jsonResponse({ ok: true, jobs: [], reason: "empty" });

  const after = new Date(now + THEME_RETRY_MINUTES * 60_000).toISOString();
  const leaseUntil = new Date(now + leaseMinutes * 60_000).toISOString();
  const jobs: { job_id: string; task: "theme"; n: number; prompt: string }[] = [];
  for (const g of planThemeJobs(posts)) {
    const ids = g.map((p) => String(p.id));
    const held = await db.from("x_posts").update({ theme_after: after }).in("id", ids);
    if (held.error) continue;
    const rids = newRids(g.length);
    const jobId = crypto.randomUUID();
    const ins = await db.from("llm_jobs").insert({
      job_id: jobId, task: "theme", worker, lease_until: leaseUntil, status: "open",
      prompt_version: CODEX_THEME_PROMPT_VERSION, items: ids.map((id, i) => ({ rid: rids[i], post_id: id })),
    });
    if (ins.error) continue;
    jobs.push({ job_id: jobId, task: "theme", n: g.length, prompt: buildThemeJobPrompt(g, rids) });
  }
  return jsonResponse({ ok: true, jobs, to_gemini: 0, deferred: 0, lease_until: leaseUntil });
}

async function submitTheme(
  db: Db, jobId: string, items: { rid: string; post_id: string }[], body: Record<string, unknown>,
  metrics: Record<string, unknown>,
): Promise<Response> {
  const parsed = body.ok === true ? parseCodexText(body.text) : null;
  const answers = themeAnswers(parsed, items.map((it) => it.rid));
  const byTheme = new Map<string, string[]>();
  const rest: string[] = [];
  for (const it of items) {
    const theme = answers.get(it.rid);
    if (!theme) { rest.push(String(it.post_id)); continue; }
    byTheme.set(theme, [...(byTheme.get(theme) ?? []), String(it.post_id)]);
  }
  let written = 0, stale = 0;
  for (const [theme, ids] of byTheme) {
    const { data, error } = await db.from("x_posts").update({ theme }).in("id", ids).is("theme", null).select("id");
    const n = error ? 0 : (data ?? []).length;
    written += n;
    stale += ids.length - n;
  }
  // 答えを使えなかった投稿は回数を数える(3回で打ち切り)
  if (rest.length) {
    const { data } = await db.from("x_posts").select("id,theme_tries").in("id", rest).is("theme", null);
    const byTries = new Map<number, string[]>();
    for (const r of (data ?? []) as { id: unknown; theme_tries: unknown }[]) {
      const n = (Number(r.theme_tries) || 0) + 1;
      byTries.set(n, [...(byTries.get(n) ?? []), String(r.id)]);
    }
    for (const [n, ids] of byTries) await db.from("x_posts").update({ theme_tries: n }).in("id", ids);
  }
  const reason = body.ok !== true ? sanitizeDetail(body.error, 120) || "worker_error" : parsed === null ? "json" : "";
  const status = written === items.length ? "done" : written > 0 ? "partial" : parsed === null && body.ok === true ? "rejected" : "failed";
  await db.from("llm_jobs").update({
    ...metrics, status, ok_count: written, fail_count: items.length - written,
    error: reason || (rest.length || stale ? `bad=${rest.length} stale=${stale}` : null),
  }).eq("job_id", jobId);
  return jsonResponse({ ok: true, written, failed: rest.length, stale, to_gemini: 0, status });
}

const releasedCol = (task: Task) => (task === "sum" ? "codex_sum_released_at" : "codex_score_released_at");
const attemptsCol = (task: Task) => (task === "sum" ? "codex_sum_attempts" : "codex_score_attempts");

// 手放す(Gemini がすぐ拾えるようにする)。自分の仮押さえだけ。
async function releaseIds(db: Db, worker: string, task: Task, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await db.from("x_posts").update({ [releasedCol(task)]: new Date().toISOString(), llm_lease_until: null, llm_lease_owner: null })
    .in("id", ids).eq("llm_lease_owner", worker);
}

// 仮押さえだけ外す(次の claim でまた Codex が拾える)。
async function unlease(db: Db, worker: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await db.from("x_posts").update({ llm_lease_until: null, llm_lease_owner: null }).in("id", ids).eq("llm_lease_owner", worker);
}

// Codex の失敗を1回数える。2回目なら手放して Gemini に渡す。共通の失敗回数(summary_attempts/score_attempts)は増やさない。
// 戻り値: Gemini に渡した件数
async function countFailure(db: Db, worker: string, task: Task, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const col = attemptsCol(task);
  const { data } = await db.from("x_posts").select(`id,${col}`).in("id", ids).eq("llm_lease_owner", worker);
  let handed = 0;
  for (const r of (data ?? []) as Record<string, unknown>[]) {
    const n = (Number(r[col]) || 0) + 1;
    const patch: Record<string, unknown> = { [col]: n, llm_lease_until: null, llm_lease_owner: null };
    if (n >= MAX_ATTEMPTS_CODEX) { patch[releasedCol(task)] = new Date().toISOString(); handed++; }
    await db.from("x_posts").update(patch).eq("id", r.id).eq("llm_lease_owner", worker);
  }
  return handed;
}

// ワーカーの終了時: 残った仮押さえをすべて手放す。要約の段階(gist が空)と採点の段階で、手放す列を分ける。
async function releaseOwner(db: Db, worker: string): Promise<{ released_sum: number; released_score: number }> {
  const now = new Date().toISOString();
  const a = await db.from("x_posts").update({ codex_sum_released_at: now, llm_lease_until: null, llm_lease_owner: null })
    .eq("llm_lease_owner", worker).is("gist", null).select("id");
  const b = await db.from("x_posts").update({ codex_score_released_at: now, llm_lease_until: null, llm_lease_owner: null })
    .eq("llm_lease_owner", worker).not("gist", "is", null).select("id");
  await db.from("llm_jobs").update({ status: "released", error: "worker_released" }).eq("worker", worker).eq("status", "open");
  return { released_sum: (a.data ?? []).length, released_score: (b.data ?? []).length };
}

// 「前回取得分」の見出しを作り直す(v1.7.1)。作り直すかは digestRefreshDecision が決める。
// 呼び出しは cron の秘密で行う(PC の秘密は x-llm-jobs でしか通らないため)。秘密の値は応答に出さない。
async function refreshDigest(db: Db): Promise<{ status: number; body: Record<string, unknown> }> {
  const { data: runs, error: runErr } = await db.from("fetch_runs")
    .select("started_at,finished_at,new_post_count").eq("list_name", DIGEST_LIST_NAME)
    .order("finished_at", { ascending: false }).limit(1);
  if (runErr) return { status: 500, body: { ok: false, error: "db_error" } };
  const run = ((runs ?? [])[0] ?? null) as { started_at: string; finished_at: string; new_post_count?: unknown } | null;

  let lastSummarizedAt: string | null = null;
  if (run && run.started_at && run.finished_at) {
    const { data: ps, error: pErr } = await db.from("x_posts").select("summarized_at")
      .eq("list_name", DIGEST_LIST_NAME).gte("fetched_at", run.started_at).lte("fetched_at", run.finished_at)
      .not("summarized_at", "is", null).order("summarized_at", { ascending: false }).limit(1);
    if (pErr) return { status: 500, body: { ok: false, error: "db_error" } };
    lastSummarizedAt = ((ps ?? [])[0]?.summarized_at ?? null) as string | null;
  }
  const { data: dg, error: dErr } = await db.from("digest_summaries").select("generated_at")
    .eq("list_name", DIGEST_LIST_NAME).eq("period_type", "last_run").limit(1);
  if (dErr) return { status: 500, body: { ok: false, error: "db_error" } };
  const digestAt = ((dg ?? [])[0]?.generated_at ?? null) as string | null;

  const decision = digestRefreshDecision({ run, lastSummarizedAt, digestAt });
  if (decision !== "refresh") return { status: 200, body: { ok: true, skipped: decision } };

  const [cron, anon] = await Promise.all([
    db.rpc("get_secret", { p_name: "xd_pipeline_secret_cron" }),
    db.rpc("get_secret", { p_name: "xd_anon_jwt" }),
  ]);
  const cronSecret = !cron.error && typeof cron.data === "string" ? cron.data : "";
  const bearer = (!anon.error && typeof anon.data === "string" && anon.data) || Deno.env.get("SUPABASE_ANON_KEY") || "";
  if (!cronSecret || !bearer) return { status: 500, body: { ok: false, error: "not_ready" } };
  try {
    const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/generate-digest-summary`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${bearer}`, "x-pipeline-secret": cronSecret },
      body: JSON.stringify({ period_type: "last_run" }),
      signal: AbortSignal.timeout(60_000),
    });
    const j = await r.json().catch(() => null) as Record<string, unknown> | null;
    const ok = r.ok && j?.ok !== false;
    return { status: 200, body: { ok, refreshed: ok, digest_status: r.status } };
  } catch (_e) {
    return { status: 502, body: { ok: false, error: "digest_call_failed" } };
  }
}
