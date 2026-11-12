-- 010: 流すの一括既読 と 保留→流すの一括移動(追加のみ。既存の表・関数は変更しない)
-- bulk_read_skim(p_dry, p_include_high)
--   未読の流す(listen_tier='skim')を日付に関係なく既読にする(read_via='user')。
--   既定では点数4以上(枠超えで流すに回った分=聴き逃し防止)を除く。p_include_high=true で含める。
--   p_dry=true は件数だけ返す: {n(対象件数), n_high(点数4以上の未読の流す)}。実行時は {n, at}。
-- bulk_unread_skim(p_at): 15分以内の一括既読(read_atがp_atと一致し read_via='user' の流す)だけを未読へ戻す。
-- bulk_hold_to_skim(p_dry, p_scores)
--   未読の保留(手動降格を除く)のうち、指定した点数(1〜2のみ)を流すへ移す。点数の指定は必須。
--   tier_initial(AIの本来の判定)は変えない。tier_assigned_at を現在時刻にする(72時間の自動既読に直ちに掛からず、今日の「流す」に出る)。
--   p_dry=true は {n, n1, n2}(指定点数ごとの件数)。実行時は {n, at}。
-- bulk_undo_hold_to_skim(p_at): 15分以内、tier_reason='manual_bulk_skim' かつ tier_assigned_at=p_at の行だけを保留へ戻す。
-- 権限: anon は x_posts.is_read / listen_tier を既に直接更新できる(002a)ため、権限の拡大にはならない。

create or replace function public.bulk_read_skim(p_dry boolean default false, p_include_high boolean default false)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare n int; nh int; v_thr int := public.cfg_num('listen_threshold', 4)::int; v_at timestamptz := now();
begin
  select count(*) filter (where score >= v_thr) into nh
    from public.x_posts where listen_tier = 'skim' and not is_read;
  if p_dry then
    select count(*) into n from public.x_posts
     where listen_tier = 'skim' and not is_read and (score is null or score < v_thr or coalesce(p_include_high, false));
    return jsonb_build_object('n', n, 'n_high', nh);
  end if;
  update public.x_posts
     set is_read = true, read_via = 'user', read_at = v_at
   where listen_tier = 'skim' and not is_read and (score is null or score < v_thr or coalesce(p_include_high, false));
  get diagnostics n = row_count;
  return jsonb_build_object('n', n, 'n_high', nh, 'at', v_at);
end $$;

create or replace function public.bulk_unread_skim(p_at timestamptz)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare n int;
begin
  if p_at is null or p_at < now() - interval '15 minutes' then
    return 0;
  end if;
  update public.x_posts
     set is_read = false, read_via = null, read_at = null
   where listen_tier = 'skim' and is_read and read_via = 'user'
     and abs(extract(epoch from (read_at - p_at))) < 0.001;
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.bulk_hold_to_skim(p_dry boolean default false, p_scores int[] default null)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare n int; n1 int; n2 int; v_at timestamptz := now();
begin
  if p_scores is null or cardinality(p_scores) = 0 or exists (select 1 from unnest(p_scores) s where s is null or s not in (1, 2)) then
    raise exception 'invalid scores';
  end if;
  if p_dry then
    select count(*) filter (where score = 1), count(*) filter (where score = 2), count(*)
      into n1, n2, n
      from public.x_posts
     where listen_tier = 'hold' and not is_read and manual_action is distinct from 'demote' and score = any (p_scores);
    return jsonb_build_object('n', n, 'n1', n1, 'n2', n2);
  end if;
  update public.x_posts
     set listen_tier = 'skim', tier_reason = 'manual_bulk_skim', tier_assigned_at = v_at
   where listen_tier = 'hold' and not is_read and manual_action is distinct from 'demote' and score = any (p_scores);
  get diagnostics n = row_count;
  return jsonb_build_object('n', n, 'at', v_at);
end $$;

create or replace function public.bulk_undo_hold_to_skim(p_at timestamptz)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare n int;
begin
  if p_at is null or p_at < now() - interval '15 minutes' then
    return 0;
  end if;
  update public.x_posts
     set listen_tier = 'hold', tier_reason = 'low_score'
   where listen_tier = 'skim' and tier_reason = 'manual_bulk_skim' and not is_read
     and abs(extract(epoch from (tier_assigned_at - p_at))) < 0.001;
  get diagnostics n = row_count;
  return n;
end $$;

do $$
declare f text;
begin
  foreach f in array array['bulk_read_skim(boolean,boolean)', 'bulk_unread_skim(timestamptz)', 'bulk_hold_to_skim(boolean,int[])', 'bulk_undo_hold_to_skim(timestamptz)']
  loop
    execute format('revoke all on function public.%s from public', f);
    execute format('grant execute on function public.%s to anon, authenticated, service_role', f);
  end loop;
end $$;
