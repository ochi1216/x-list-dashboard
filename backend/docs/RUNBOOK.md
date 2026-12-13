# 運用手順(障害時・設定変更)

## 止める・戻す
- 全LLM呼び出しを止める: `update tuning_config set value='true'::jsonb where key='kill_switch';`(画面の設定タブからも可。解除は false)。
- 採点・区分だけ止める: `score_enabled` / `tier_assign_enabled` を false。
- 自動既読化: `auto_expire_enabled`(暫定中は false。本番化は答え合わせ60件の後)。
- 旧版へ戻す: `backend/legacy/*.ts` をそのまま再デプロイ(summarize-x-post=v7, generate-digest-summary=v1, TI系=各最新)。新cronは `select cron.unschedule('x_tick');` 等で停止(旧cron jobid 5〜8は残してある)。
- Codex への移管(v1.7.0)を止める: `llm_backend_x` を `"gemini"` に戻す(管理画面の設定、またはSQL)。Gemini は次の x_tick(5分以内)から仮押さえ・待ちに関係なく全件を拾う。PC のワーカーは claim で `backend_gemini` を受けて何もしない。
- DBの退避: スキーマ `backup_20261005` に x_posts / fetch_runs / digest_summaries / cron定義の写し。

## モデル切替
- 現行は `model_state.current_model`。提供終了(404等)を連続3回検知すると、`model_config.enabled=true` の次候補へ自動で切替(通知あり)。3.5/3.1は予行演習(model-healthの `rehearse`)で検証し `commit` するまで enabled=false。
- 手動切替: `select model_set_current('gemini-3.5-flash-lite','manual');`

## 秘密(Vault。名前は xd_ 始まり)
xd_pipeline_secret_cron(cron→各関数)、xd_pipeline_secret_win(Windows→summarize-x-post用の低権限)、xd_admin_token_key(管理トークン署名)、xd_ntfy_topic、xd_healthcheck_daily_url / weekly_url、xd_anon_jwt、xd_pipeline_secret_pc(PC の Codex ワーカー→x-llm-jobs。値は PC の ScriptsSecrets に置く)。表示・変更は SQL か 管理API(`set_healthcheck`)のみ。リポジトリには置かない。

## X専用Geminiキー(越智さんの作業)
1. Google AI Studio で新しいプロジェクト(例: x-dashboard)を作りAPIキーを発行(請求はプロジェクト単位で見える)。
2. Supabase ダッシュボード > Edge Functions > Secrets に `GEMINI_API_KEY_X` として登録。未設定の間は従来の `GEMINI_API_KEY` で動く。
3. 月に1回、Googleの請求額を画面の費用タブへ入力して実績と照合(任意)。

## Windows側の取得スキル(文書のみ・今回は未配備)
- 認証必須化の準備: summarize-x-post を呼ぶ箇所に `x-pipeline-secret: <xd_pipeline_secret_win の値>` ヘッダを追加(値はSQLで取得して越智さんが貼る)。未付与の呼び出し件数は ops_events(kind=unauth_call)で確認できる。付与後に管理APIで `pipeline_auth_mode` を `enforce` へ。
- Phase 5(参照先要約)の取得拡張: 外部リンクURL・カード題名/説明・引用元本文を x_posts.ref_url/ref_title/ref_desc/quoted_text へ保存する固定JS抽出を追加(抽出失敗でも従来どおり動くこと)。サーバー側は `ref_enabled=false` の列のみ。有効化は別途検証。

## デプロイ順(本番反映。この順番だけを使う。cronと区分確定の開始は必ず最後)
0. 事前確認(006の前): 取得スキル(Windows)が anon キーで x_posts / fetch_runs へ直接書いていないこと。2026-10-05〜06 のログ(PostgREST経由のPOST)では x_posts・fetch_runs へのPOSTは0件で、書き込みはMCP(execute_sql)経由と確認済み。念のため `query_logs` で `POST /rest/v1/x_posts` `POST /rest/v1/fetch_runs` が無いことを再確認する。
0b. Edge Function のデプロイ用ファイルは `bash backend/build.sh` で `backend/dist/<関数>/` に作る(共通部品を `_<名前>.ts` として同梱)。
1. DB: `20261005_005_summary_attempts.sql` → `20261005_006_review_fixes.sql`(加算のみ・冪等。001〜003cは適用済み)。直後に下の「本番適用前チェック」を実行して期待値を確認。
   - 戻し: どちらも冪等なので、途中で失敗したら同じファイルを再実行。権限を戻す場合(通常は不要): `grant insert, update, delete on public.fetch_runs, public.digest_summaries to anon;` と、x_posts は `grant insert, delete on public.x_posts to anon;` および `grant update on public.x_posts to anon;`(列単位の is_read/is_starred に絞る前の状態へ戻す)。関数は 001〜003c と 005 の `create or replace` を再適用すれば旧定義へ戻る。
   - 確認: `select column_name from information_schema.columns where table_name='x_posts' and column_name='summary_attempts';` が1行。
2. 初期化: 下の「初期設定手順」の1(ops_bootstrap)・3(プロファイル承認)・4(GEMINI_API_KEY_X)を先に済ませる。秘密が無いまま cron を入れると、x_tick は `{"summarize":true}` を返すのに call_fn が何も呼ばない(ops_events に secrets_missing が出る)ので、動いたように見えてしまう。
3. 新関数: score-x-posts → model-health → admin-api(verify_jwt=true)。確認: `list_edge_functions` で各関数が ACTIVE・verify_jwt=true。
   - 戻し: 関数ごとに前の版へ再デプロイ(新関数は削除でなく、cronに入れないことで停止)。
4. summarize-x-post(005の `summary_attempts` を使う版。必ず手順1の後)。戻し: `backend/legacy/summarize-x-post.v7.ts` を再デプロイ。
5. generate-digest-summary → TI系3関数。戻し: legacy を再デプロイ。
   - 2026-10-06の本番配備では、generate-digest-summary は(巨大で手転記に向かないため)型を剥がしたJS(`index.js`+`_digest.js`ほか。esbuildで型除去・空白圧縮)で配備した。動作はTS版と同じ。次回の更新はCLI(`supabase functions deploy`)でTS版を配備するのが安全。
6. 動作確認(cron前): 各関数を `x-pipeline-secret` つきで1回ずつ呼ぶ、または `select public.x_tick();` を実行し、`select * from net._http_response order by id desc limit 5;` で call_fn の結果(200)を確認。ops_events に error が無いこと。
7. `tier_scope_from` を設定(初期設定手順の2。これを入れた時点から区分確定が始まるため、プロファイル承認とキー設定の後)。
8. `20261005_004_cron.sql`(定期実行の登録。x_hourlyは毎時3分)。確認: cron.job が新6本+旧7本=13本。管理画面の費用・通知タブが開くこと。
9. enforce への切替(認証必須化)は、取得スキルが `x-pipeline-secret`(win)を付けるようになり、旧cron 6/7/8(anon JWTのみ)を x_tick 等へ寄せ、取得スキルの post_url 指定の再要約(log中でも403)が無いことを確認してから。未付与の呼び出しは ops_events(unauth_call)で見るが、通知は360分に1回に集約されるため件数としては使えない。件数は `select count(*) from net._http_response ...` や関数ログで確認する。

### 追加: 保留の一括既読(v1.1.0・加算のみ・冪等)
- `20261009_007_bulk_hold.sql` を適用(`bulk_read_hold` / `bulk_unread_hold`)。戻し: `drop function public.bulk_read_hold(boolean); drop function public.bulk_unread_hold(timestamptz);`(画面は通信失敗の表示になるだけで他に影響しない)。
- 適用後の確認: `select public.bulk_read_hold(true);`(件数だけ。何も変更しない)。

### 追加: 👍👎フィードバック(v1.4.0・加算のみ・冪等)
- `20261020_008_feedback.sql` を適用(`post_feedback` 表と `feedback_set` / `feedback_list` / `feedback_report`)。戻し: `drop function public.feedback_set(text,int,text); drop function public.feedback_list(int); drop function public.feedback_report(int); drop table public.post_feedback;`(画面は通信失敗の表示になるだけ)。
- 適用後の確認: `select public.feedback_report(28);`(集計だけ。何も変更しない)。

### 追加: PC取得の失敗通知(v1.5.0・置換のみ・冪等)
- `20261102_009_fetch_report.sql` を適用(`fetch_report` 追加、`notify_ops` と `x_hourly` の置換)。**006を再適用すると notify_ops / x_hourly が古い版に戻る**ので、006を再適用したら009も再適用する(tests/sql/run.sh は両方を再適用する)。
- 戻し: `drop function public.fetch_report(text,text);` と、006の `notify_ops` / `x_hourly` を再適用。
- 適用後の確認: `select public.fetch_report('invalid_probe','x');` が `{"ok":false,"error":"invalid_kind"}`(通知は飛ばない)。本物の種類で呼ぶと、実際にntfyが鳴る。
- PC側: `backend/pc/daily-x-fetch.ps1` で `x-follow-list\scripts\daily-x-fetch.ps1` を置き換える。

### 追加: Codex 移管の受け口(v1.7.0・加算と x_tick の置換・冪等)
- 順番: `20261213_011_codex_jobs.sql` → `x-llm-jobs`(新規・verify_jwt=true) → `score-x-posts` → `summarize-x-post` → `admin-api`。関数は `bash backend/build.sh` で作る(`_scoring.ts`・`_summary_prompt.ts`・`_codex_jobs.ts` が同梱される)。**011 を先に**入れる(関数がビューを読むため)。
- **006 を再適用すると x_tick が古い版に戻る**ので、006 を再適用したら 009 と 011 も再適用する(tests/sql/run.sh は3つとも再適用する)。
- 反映しても `llm_backend_x='gemini'` のあいだは動きが変わらない。切り替え(codex_first)は PC 側(M2)ができてから。
- 適用後の確認(何も変えない): `select public.gemini_ok(now(), now() + interval '1 hour', null);` が true(gemini)。`select count(*) from public.x_posts_gemini_sum;` が x_posts と同じ件数。`select length(public.get_secret('xd_pipeline_secret_pc'));` が 64。`select count(*) from public.llm_claim('sum','check-only-0',1,20);` が 0(gemini なので押さえない)。
- 戻し: 関数は前の版を再デプロイ(summarize-x-post・score-x-posts は 011 のビューを読むので、**関数を先に戻してから** DB を戻す)。DB は 006(x_tick)と 009 を再適用すれば x_tick が 011 前に戻る。列・表・ビューは残しても害はない(消すなら `drop view public.x_posts_gemini_sum, public.x_posts_gemini_score; drop function public.llm_claim(text,text,int,int); drop function public.gemini_ok(timestamptz,timestamptz,timestamptz); drop table public.llm_jobs;`)。

### 本番適用前チェック(006の直後・必須)
anon / authenticated が書ける範囲を確認する。x_posts は `is_read` と `is_starred` の更新だけ、fetch_runs と digest_summaries は SELECT のみ。
```sql
-- (1) x_posts: 書ける列
select grantee, privilege_type, column_name from information_schema.column_privileges
 where table_name='x_posts' and grantee in ('anon','authenticated') and privilege_type='UPDATE'
 order by grantee, column_name;
-- 期待: anon / authenticated それぞれ is_read, is_starred の2行ずつ(計4行)だけ
-- (2) 3表の表権限
select table_name, grantee, privilege_type from information_schema.role_table_grants
 where table_schema='public' and table_name in ('x_posts','fetch_runs','digest_summaries')
   and grantee in ('anon','authenticated')
 order by table_name, grantee, privilege_type;
-- 期待: 3表×(anon, authenticated)とも SELECT の行だけ(計6行)。
--       INSERT / UPDATE / DELETE / TRUNCATE / REFERENCES / TRIGGER が1行でもあれば未適用か取り残し → 006のREVOKEを再実行
-- (3) fetch_runs / digest_summaries に列単位のUPDATE/INSERT権限が残っていないこと
select table_name, grantee, privilege_type, column_name from information_schema.column_privileges
 where table_schema='public' and table_name in ('fetch_runs','digest_summaries')
   and grantee in ('anon','authenticated') and privilege_type in ('INSERT','UPDATE');
-- 期待: 0行
```
(x_postsのUPDATEが2列だけ、fetch_runs / digest_summaries はanonにSELECTのみ。書くのはEdge Function(service role)だけ。)

### 要約の試行回数のリセット
要約が3回失敗した投稿(`summary_attempts >= 3`)は自動では再試行されない。原因(キー・モデル・入力)を直した後に再開する:
```sql
update public.x_posts set summary_attempts = 0 where gist is null;
```
(要約不能の投稿は区分確定の「未採点待ち」からも外れるため、バッチの確定は遅れない。)

## 初期設定手順(デプロイ順の2と7から参照)
1. 初期化(一度だけ): `select public.ops_bootstrap();` が秘密4種(xd_ntfy_topic / xd_pipeline_secret_cron / xd_pipeline_secret_win / xd_admin_token_key。未設定のものだけ作る)と、一回限り・7日有効のセットアップコードを作って返す。コードは戻り値にだけ出るので、その場で管理画面の初回設定に入力しパスフレーズを決める。`xd_anon_jwt` は ops_bootstrap の対象外で、別途 `set_secret` で設定済み。
2. (デプロイ順の7で実行。プロファイル承認とキー設定の後) 区分確定の開始日 `tier_scope_from`(ISO文字列)を設定。これより前は区分・自動既読の対象外。未設定の間は確定も要点生成も動かない。確定は未採点のまま4時間で強制されるので、採点の準備(プロファイル・キー)が整う前に設定しない:
   ```sql
   insert into public.tuning_config(key, value) values ('tier_scope_from', to_jsonb('2026-10-06T00:00:00Z'::text))
   on conflict (key) do update set value = excluded.value, updated_at = now();
   ```
3. 関心プロファイル `interest_profile`: 本文はDBのみ(リポジトリ・文書には書かない)。管理画面の設定タブで本文を確認・承認(approve)する。承認されるまで status=draft(draftでも採点は始まる)。
4. `GEMINI_API_KEY_X` を Edge Functions の Secrets へ(上の「X専用Geminiキー」参照)。
5. モデルの予行演習(3.5 / 3.1 を有効化する前に): model-health の `rehearse` を n>=20 で実行し、`commit:true` で enabled に確定する。cron専用なので `x-pipeline-secret` が要る。値はリポジトリに書かず、SQLで取得して使う:
   ```sql
   select public.get_secret('xd_pipeline_secret_cron');   -- 出力をシェルの変数に入れる(履歴・ファイルに残さない)
   ```
   ```bash
   curl -sS -X POST "https://bpdkdwtevqsqgsxlahmd.supabase.co/functions/v1/model-health" \
     -H "Authorization: Bearer $ANON_JWT" -H "apikey: $ANON_JWT" \
     -H "x-pipeline-secret: $PIPELINE_SECRET_CRON" -H "Content-Type: application/json" \
     -d '{"action":"rehearse","model":"gemini-3.5-flash-lite","n":20,"commit":true}'
   ```
   `$ANON_JWT` は anon key、`$PIPELINE_SECRET_CRON` は上のSQLの出力。n は20以上。`commit:true` を付けない呼び出しは確認だけ(確定しない)。2.5の終了見込みは2026-10-16。それまでに済ませる。

## 失敗状態のリセット(原因を直した後に実行)
```sql
-- 採点が3回失敗(score_state='failed')した投稿を再採点の対象へ戻す
update public.x_posts set score_state=null, score_attempts=0 where score_state='failed';
-- 読み下し(speech)を再試行の対象へ戻す(speech_at が入っていると再起動しない)
update public.x_posts set speech_at=null where speech_body is null and speech_at is not null;
-- 管理画面のログイン失敗回数(ロックアウト)を解除
update public.admin_auth set failed_count=0;
```
(speech のリセットは、条件を付けずに `update public.x_posts set speech_at=null` とすると読み下し済みの行も対象になるので、上の条件付きを使う。)

### 備考
- `xd_anon_jwt` は Vault に設定済み(`set_secret` で別途設定。`ops_bootstrap()` の対象ではない)。`ops_bootstrap()` は存在し、秘密4種(ntfyトピック・cron用/Windows用の共有シークレット・管理トークン署名鍵)とセットアップコードを作る(上の初期設定手順1)。
- `digest_due()` の条件は2つだけ(Edge側 digest.ts の runToday と完全に同じ基準。同じ状態を両方へ与える試験が `backend/tests/sql/run.sh` にある): `tuning_config.digest_last_attempt_at`(ISO文字列)から30分以内なら false(失敗の連打防止)/ 当日の ok・empty 行から `digest_min_interval_hours` 以内なら false。failed・paused 行の有無は見ない。キーが無ければ試行の制限なし。生成が失敗(Geminiの認証エラー含む)しても、再試行は30分基準だけで止まる(6時間は止まらない)。認証エラーは `gemini_auth`(error・360分に1回)を出す(model-health の probe / rehearse も同じ)。
- x_hourly の警報: 直近1時間のGemini呼び出しでエラー率50%以上(10回以上のとき)→ `llm_error_rate`、最初の投稿から4時間+5分(強制確定は x_tick が5分ごとに拾うため余裕を持たせる)を超えて区分が確定しない投稿が残る → `tier_stalled`(どちらも warn・360分に1回)。
- 環境起因のエラー(`llm_env_error`・warn・360分に1回): 要約/採点の1回の実行で、LLM処理した全件が同種の4xx・空応答・形式不正(3件以上。例 400 の非対応設定)だったときは、`summary_attempts` / `score_attempts` に数えず `detail='http 400 x件数'` で通知する。原因(モデル・設定・請求)を直せば次のtickで自動再開。一部が成功した・2件以下の失敗は従来どおり数える。
- `usage_log_failed`(error・360分に1回): 同一実行で llm_usage の記録が連続3回以上失敗したとき。費用ガードが使用量を集計できず盲目になっているので、DB・権限を確認する。
