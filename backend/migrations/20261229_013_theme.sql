-- 投稿の大項目の色分け(v1.8.0)。追加だけで、既存の列・データは変えない。
--  ・x_posts.theme      : 大項目の名前(7つ、または「その他」)。PC の Codex が付ける。公開画面からは書き換えられない(列の権限は既読と★だけ)。
--  ・x_posts.theme_tries: 答えを使えなかった回数。3回で打ち切る。
--  ・x_posts.theme_after: この時刻まで取り直さない(同じ回で同じ投稿を繰り返さないため)。
--  ・llm_jobs.task      : 'theme' を足す。
--  ・theme_enabled      : false にすると色分けだけが止まる(要約・採点は動き続ける)。
alter table public.x_posts
  add column if not exists theme text,
  add column if not exists theme_tries smallint not null default 0,
  add column if not exists theme_after timestamptz;

alter table public.llm_jobs drop constraint if exists llm_jobs_task_check;
alter table public.llm_jobs add constraint llm_jobs_task_check check (task in ('sum', 'score', 'theme'));

insert into public.tuning_config(key, value, note) values
  ('theme_enabled', 'true'::jsonb, '大項目の色分け。false で色分けだけを止める')
on conflict (key) do nothing;
