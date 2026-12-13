-- 011: 要約・採点を PC の Codex CLI へ回すための受け口(設計 v1.1 / M1)。加算のみ・何度流しても同じ結果。
-- 既定の llm_backend_x='gemini' のあいだは、今までと同じ動きになる(Gemini 側の待ちも Codex の受け付けも働かない)。
--
--  ・x_posts に仮押さえ(lease)と Codex 専用の失敗回数・手放した時刻を足す。
--  ・Gemini が手を付けてよいかの判定を gemini_ok() 1つにまとめ、要約・採点の Edge と x_tick が同じ判定を使う。
--    Edge からは判定済みのビュー x_posts_gemini_sum / x_posts_gemini_score を読む(判定を TS に複製しない)。
--  ・Codex の記録は llm_jobs に入れる(llm_usage には入れない = 費用ガード・警報・週次の集計は今までどおり Gemini だけを数える)。
--  ・PC 専用の秘密 xd_pipeline_secret_pc を Vault に作る(値は表示しない)。

-- ---------- 列 ----------
alter table public.x_posts add column if not exists llm_lease_until timestamptz;
alter table public.x_posts add column if not exists llm_lease_owner text;
alter table public.x_posts add column if not exists codex_sum_released_at timestamptz;
alter table public.x_posts add column if not exists codex_score_released_at timestamptz;
alter table public.x_posts add column if not exists codex_sum_attempts int not null default 0;
alter table public.x_posts add column if not exists codex_score_attempts int not null default 0;
-- anon は x_posts を表単位で読める(書けるのは is_read / is_starred だけ)。新しい列も読めるが、中身は仮押さえの時刻・
-- ワーカーの ID(PC が作る乱数。個人の情報を入れない)・失敗回数だけで、秘密は入れない。

create index if not exists x_posts_llm_lease_owner_idx on public.x_posts (llm_lease_owner) where llm_lease_owner is not null;

-- ---------- 記録の表 ----------
create table if not exists public.llm_jobs (
  id            bigserial primary key,
  job_id        text not null unique,
  task          text not null check (task in ('sum', 'score')),
  worker        text not null,
  created_at    timestamptz not null default now(),
  lease_until   timestamptz not null,
  submitted_at  timestamptz,
  status        text not null default 'open' check (status in ('open', 'done', 'partial', 'rejected', 'failed', 'released')),
  items         jsonb not null,      -- [{rid, post_id, kind}](rid はランダムな ID。投稿 ID は PC へ渡さない)
  prompt_version text,
  model         text,
  sec           numeric,
  tokens_in     int,
  tokens_out    int,
  tokens_cached int,
  ok_count      int,
  fail_count    int,
  error         text
);
create index if not exists llm_jobs_created_idx on public.llm_jobs (created_at desc);
alter table public.llm_jobs enable row level security;
revoke all on table public.llm_jobs from anon, authenticated;
revoke all on sequence public.llm_jobs_id_seq from anon, authenticated;

-- ---------- 設定(無ければ足す。既にあれば変えない) ----------
insert into public.tuning_config(key, value, note) values
  ('llm_backend_x', '"gemini"'::jsonb, 'X の要約・採点の経路: gemini / codex_first / codex_only'),
  ('llm_grace_minutes', '60'::jsonb, 'codex_first: Codex を待つ分数(要約は取得から・採点は要約から)'),
  ('codex_score_batch', '10'::jsonb, 'Codex の採点をまとめる件数(M0: 10件が最良)'),
  ('codex_sum_batch', '1'::jsonb, 'Codex の要約をまとめる件数(1 = 1件ずつ)'),
  ('codex_lease_minutes', '20'::jsonb, 'Codex の仮押さえの分数')
on conflict (key) do nothing;

-- ---------- 判定 ----------
-- p_base: 待ちの起点(要約は fetched_at、採点は coalesce(summarized_at, fetched_at))
--  gemini      : 常に true
--  codex_first : 仮押さえ中は false。Codex が手放したか、起点から llm_grace_minutes を過ぎたら true
--  codex_only  : 仮押さえ中は false。Codex が手放したものだけ true(画像の要約など Codex に回さないものを含む)
create or replace function public.gemini_ok(p_base timestamptz, p_lease_until timestamptz, p_released_at timestamptz)
returns boolean language sql stable set search_path = public, pg_temp as $$
  select case coalesce(public.cfg('llm_backend_x') #>> '{}', 'gemini')
    when 'codex_first' then (p_lease_until is null or p_lease_until < now())
      and (p_released_at is not null
           or p_base < now() - make_interval(mins => greatest(0, least(1440, coalesce(public.cfg_num('llm_grace_minutes', 60), 60)::int))))
    when 'codex_only' then (p_lease_until is null or p_lease_until < now()) and p_released_at is not null
    else true
  end
$$;

-- Edge(service_role)専用のビュー。列は x_posts と同じ(作成時点の列)。
create or replace view public.x_posts_gemini_sum with (security_invoker = true) as
  select * from public.x_posts p
   where public.gemini_ok(p.fetched_at, p.llm_lease_until, p.codex_sum_released_at);
create or replace view public.x_posts_gemini_score with (security_invoker = true) as
  select * from public.x_posts p
   where public.gemini_ok(coalesce(p.summarized_at, p.fetched_at), p.llm_lease_until, p.codex_score_released_at);
revoke all on table public.x_posts_gemini_sum from anon, authenticated;
revoke all on table public.x_posts_gemini_score from anon, authenticated;
grant select on table public.x_posts_gemini_sum, public.x_posts_gemini_score to service_role;

-- ---------- 仮押さえ(x-llm-jobs だけが呼ぶ) ----------
-- 未処理で、Codex の失敗が2回未満・手放していない・仮押さえが無い(切れた)投稿を、新しい順に最大 p_limit 件押さえる。
-- 戻り値の id は文字列(本番の x_posts.id は uuid。試験DBは bigint。どちらでも同じに扱えるように)。
-- codex_first のときは待ちの時間内のものだけ(過ぎたものは Gemini が拾うので、取り合いにしない)。
create or replace function public.llm_claim(p_task text, p_owner text, p_limit int, p_lease_minutes int)
returns table(id text) language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_backend text := coalesce(public.cfg('llm_backend_x') #>> '{}', 'gemini');
  v_grace interval := make_interval(mins => greatest(0, least(1440, coalesce(public.cfg_num('llm_grace_minutes', 60), 60)::int)));
  v_lease interval := make_interval(mins => greatest(5, least(60, coalesce(p_lease_minutes, 20))));
  v_limit int := greatest(1, least(100, coalesce(p_limit, 10)));
  v_from timestamptz;
begin
  if v_backend not in ('codex_first', 'codex_only') or coalesce(p_owner, '') = '' then return; end if;
  if p_task = 'sum' then
    return query
    with c as (
      select p.id from public.x_posts p
       where p.gist is null and p.summary_attempts < 3
         and p.codex_sum_released_at is null and p.codex_sum_attempts < 2
         and p.fetched_at > now() - interval '3 days'
         and (p.llm_lease_until is null or p.llm_lease_until < now())
         and (v_backend = 'codex_only' or p.fetched_at >= now() - v_grace)
       order by p.fetched_at desc
       limit v_limit
       for update skip locked)
    update public.x_posts x set llm_lease_until = now() + v_lease, llm_lease_owner = p_owner
      from c where x.id = c.id
    returning x.id::text;
  elsif p_task = 'score' then
    v_from := public.score_pool_from();
    if v_from is null or not public.cfg_bool('score_enabled', true) then return; end if;
    return query
    with c as (
      select p.id from public.x_posts p
       where p.summary is not null and p.score_state is null and p.score_attempts < 3
         and p.codex_score_released_at is null and p.codex_score_attempts < 2
         and p.fetched_at >= v_from
         and (p.llm_lease_until is null or p.llm_lease_until < now())
         and (v_backend = 'codex_only' or coalesce(p.summarized_at, p.fetched_at) >= now() - v_grace)
       order by p.fetched_at desc
       limit v_limit
       for update skip locked)
    update public.x_posts x set llm_lease_until = now() + v_lease, llm_lease_owner = p_owner
      from c where x.id = c.id
    returning x.id::text;
  end if;
end $$;
revoke all on function public.llm_claim(text, text, int, int) from public, anon, authenticated;
grant execute on function public.llm_claim(text, text, int, int) to service_role;
revoke all on function public.gemini_ok(timestamptz, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.gemini_ok(timestamptz, timestamptz, timestamptz) to service_role;

-- ---------- PC 専用の秘密 ----------
do $$
begin
  if public.get_secret('xd_pipeline_secret_pc') is null then
    -- gen_random_uuid() は本体の機能(暗号論的な乱数。2つで約244ビット)。pgcrypto に頼らない
    perform public.set_secret('xd_pipeline_secret_pc',
      replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''));
  end if;
end $$;

-- ---------- x_tick(006を置き換え): 要約・採点の起動条件に gemini_ok を足す ----------
-- 待ちの間(Codex が押さえている・待ちの時間内)に、5分ごとに Edge を空振りで起こさないため。
-- gemini のときは gemini_ok が常に true なので、006 と同じ動きになる。
create or replace function public.x_tick()
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare v_from timestamptz; v_scope timestamptz; r jsonb := '{}'::jsonb; v_call boolean;
begin
  if public.cfg_bool('kill_switch', false) then
    return jsonb_build_object('kill', true);
  end if;
  if exists (select 1 from public.x_posts where gist is null and summary_attempts < 3
             and fetched_at > now() - interval '3 days' and fetched_at < now() - interval '1 minute'
             and public.gemini_ok(fetched_at, llm_lease_until, codex_sum_released_at)) then
    perform public.call_fn('summarize-x-post', jsonb_build_object('limit', 60, 'mode', 'tick'));
    r := r || jsonb_build_object('summarize', true);
  end if;
  v_from := public.score_pool_from();
  begin
    v_scope := (public.cfg('tier_scope_from') #>> '{}')::timestamptz;
  exception when others then
    v_scope := null;
  end;
  v_call := false;
  if v_from is not null and public.cfg_bool('score_enabled', true) and (
       exists (select 1 from public.x_posts where summary is not null and score_state is null
               and score_attempts < 3 and fetched_at >= v_from
               and public.gemini_ok(coalesce(summarized_at, fetched_at), llm_lease_until, codex_score_released_at))
    or (public.cfg_bool('speech_enabled', true) and exists (
          select 1 from public.x_posts where listen_tier = 'listen' and speech_body is null and speech_at is null and not is_read))) then
    v_call := true;
  end if;
  if not v_call and v_scope is not null and public.cfg_bool('tier_assign_enabled', true)
     and exists (select 1 from public.x_posts where batch_key is null and fetched_at >= v_scope) then
    v_call := true;
  end if;
  if v_call then
    perform public.call_fn('score-x-posts', jsonb_build_object('mode', 'tick'));
    r := r || jsonb_build_object('score', true);
  end if;
  if public.digest_due() then
    perform public.call_fn('generate-digest-summary', jsonb_build_object('period_type', 'today'));
    r := r || jsonb_build_object('digest', true);
  end if;
  perform public.notify_ops();
  return r;
end $$;
