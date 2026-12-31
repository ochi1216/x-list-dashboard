-- 関心に合う新発表の3点を4点に上げる(v1.9.0)。設定の行を足すだけで、既存の列・データは変えない。
--  ・codex_boost_interests: 上げる関心の id の配列。空の配列なら上げない(既定)。
insert into public.tuning_config(key, value, note) values
  ('codex_boost_interests', '[]'::jsonb, 'Codex の採点で、新発表の3点を4点に上げる関心の id。[] で止める')
on conflict (key) do nothing;
