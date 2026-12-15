-- 012: author_scoreboard の基準を「採点の系統」(Codex か Gemini か)で決める (v1.7.2, M3・監査 M2)
--  006 までは「最新の scored 行」のモデル名と完全に同じ行だけを数えていた。
--  Codex へ切り替えると、モデル名(codex:<名前>)が替わるたびに母集団が割れ、切り替え直後は数日分しか数えられない。
--  ここでは:
--   - 系統 = scored_model が 'codex:' で始まれば codex、それ以外(gemini-…・空)は gemini。
--   - 基準の系統 = 期間内(p_weeks 週)の scored 行でいちばん多い系統(同数なら最新の scored 行の系統)。
--     期間内に scored 行が無ければ、最新の scored 行の系統。
--   - 基準のプロファイル版 = 基準の系統の、最新の scored 行の版(006 と同じ考え方を系統の中で使う)。
--   - rule 行は 006 と同じく常に母集団に含め、skipped(score NULL)は含めない。
--  戻り値の形・判定(12件未満=hold、wilson_lo(低率)>=0.6 かつ昇格0=exclude_candidate)は 006 と同じ。
--  weekly_report はこの関数を呼ぶだけなので変更しない。

create or replace function public.score_family(p_model text)
returns text language sql immutable set search_path = public, pg_temp as $$
  select case when p_model like 'codex:%' then 'codex' else 'gemini' end
$$;

create or replace function public.author_scoreboard(p_weeks int default 4)
returns table (author_handle text, author_name text, n int, scored_n int, low_n int, high_n int, promotes int,
               low_rate numeric, high_rate numeric, low_lo numeric, high_hi numeric, mean numeric, verdict text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare v_fam text; v_pv int;
begin
  -- 期間内でいちばん多い系統(同数なら新しい行を持つ系統)
  select public.score_family(ps.scored_model) into v_fam
    from public.post_scores ps
   where ps.posted_at >= now() - make_interval(weeks => p_weeks)
     and ps.score is not null and ps.score_state is distinct from 'rule' and ps.score_state is distinct from 'skipped'
   group by public.score_family(ps.scored_model)
   order by count(*) desc, max(ps.posted_at) desc nulls last
   limit 1;
  if v_fam is null then
    select public.score_family(ps.scored_model) into v_fam
      from public.post_scores ps
     where ps.score is not null and ps.score_state is distinct from 'rule' and ps.score_state is distinct from 'skipped'
     order by ps.posted_at desc nulls last limit 1;
  end if;
  select ps.profile_version into v_pv
    from public.post_scores ps
   where ps.score is not null and ps.score_state is distinct from 'rule' and ps.score_state is distinct from 'skipped'
     and public.score_family(ps.scored_model) = v_fam
   order by ps.posted_at desc nulls last limit 1;
  return query
  with b as (
    select ps.* from public.post_scores ps
    where ps.posted_at >= now() - make_interval(weeks => p_weeks)
      and ps.score is not null
      and (ps.score_state = 'rule'
           or (ps.score_state is distinct from 'skipped'
               and public.score_family(ps.scored_model) = v_fam
               and ps.profile_version is not distinct from v_pv))
  ), a as (
    select b.author_handle as ah, max(b.author_name) as an, count(*)::int as cnt,
           count(*) filter (where b.score <= 2)::int as lown, count(*) filter (where b.score >= 4)::int as highn,
           count(*) filter (where b.manual_action = 'promote')::int as prom, avg(b.score) as m
    from b group by b.author_handle)
  select a.ah, a.an, a.cnt, a.cnt, a.lown, a.highn, a.prom,
         round(a.lown::numeric / a.cnt, 3), round(a.highn::numeric / a.cnt, 3),
         round(public.wilson_lo(a.lown, a.cnt), 3), round(public.wilson_hi(a.highn, a.cnt), 3), round(a.m, 2),
         case when a.cnt < 12 then 'hold'
              when public.wilson_lo(a.lown, a.cnt) >= 0.6 and a.prom = 0 then 'exclude_candidate'
              else 'keep' end
  from a order by a.lown desc, a.cnt desc;
end $$;

-- 006 と同じ権限(admin-api は service_role で呼ぶ。anon・authenticated には出さない)
revoke all on function public.author_scoreboard(int) from public, anon, authenticated;
grant execute on function public.author_scoreboard(int) to service_role;
revoke all on function public.score_family(text) from public, anon, authenticated;
grant execute on function public.score_family(text) to service_role;
