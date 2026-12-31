# CHANGELOG(backend)

## v1.9.0 (2026-12-31) 関心に合う新発表の3点を4点に上げる(Codex の採点だけ)
- 目的: Codex は同じ指示文でも、関心に合う新発表を3点に留めやすく、4点以上の割合が Gemini より低い(16.4% 対 21.5%)。少しだけ増やす(目標 19% 前後)。
- x-llm-jobs: 種類が news・元の点が3・関心が設定 `codex_boost_interests` にある・根拠が入力にある、のすべてに合う投稿を4点にする。`score_raw` は3のまま、`cap_reason` に `news_boost` を残す。Gemini の採点、ほかの種類・点、過去の投稿は変えない。指示文も変えない。
- DB(追加): `20261231_014_news_boost.sql`。設定 `codex_boost_interests`(既定は空の配列=上げない)。
- 反映の順: DB → x-llm-jobs → 設定に関心の id を入れる。
- 止め方: `codex_boost_interests` を `[]` にする(次の採点から。付いた点は残る)。
- 本番での確認が要る項目: 1週間で4点以上の割合が 18〜20% になること / 「聴く」の中身に違和感がないこと。

## v1.8.0 (2026-12-29) 投稿を大項目で色分けする
- 聴く・流す(index_beta.html): カードの上端に、大項目の色の帯と名前を出す。Claude / Google / OpenAI / Microsoft / ほかのAIツール / AIの活用・業界・社会 / テック・世の中。「その他」と未分類は帯を出さない。一覧は変えない。
- x-llm-jobs: claim の task に `theme` を追加(対象: 未読の聴く・流すで、取得が3日以内・見出しがあるもの)。1問40件・1回240件まで。答えの名前が表に無い投稿は色なしのままにし、3回で打ち切る。取った投稿は45分は取り直さない。Gemini の予備は無い(Codex が使えない間は色なし)。
- 採点・要約の問題文と動きは変えていない。
- DB(追加): `20261229_013_theme.sql`。`x_posts.theme` / `theme_tries` / `theme_after`、`llm_jobs.task` に `theme`、設定 `theme_enabled`。
- PC: ワーカー 1.1.0(home-pc-workspace の x-follow-list)。見出しの作り直しのあとに色分けをする。`worker.json` の `tasks` に `"theme"` を足す。
- 反映の順: DB → x-llm-jobs → PC → 画面。
- 止め方: `tuning_config` の `theme_enabled` を `false`(付いた色は残る)。経路を `gemini` に戻すと色分けも止まる。
- 実機(iPhone)での確認が要る項目: 聴く・流すのカードに帯が出て、題と本文が隠れないこと / 翌日の回で新しい投稿にも色が付くこと / 色の見分けがつくこと。

## v1.7.4 (2026-12-29) 読み上げの速度を一覧から選ぶ
- 聴く・一覧(index_beta.html): 速度のボタンを、押すと候補が並ぶ欄(iPhone の標準の選ぶ画面)に変更。1.5x→1.2x が5回押しから、開いて選ぶの2回になる。候補の速度は変えていない。
- 一覧: 長押しで出ていた候補は廃止(幅390pxで 1x〜1.5x が画面の外に出ていた)。「⋯」のメニューを閉じている間、見えない速度・投稿者送りのボタンが押せていたのも直した。
- DB・関数の変更なし。
- 実機(iPhone)での確認が要る項目: 速度を押して候補が出ること・画面が拡大しないこと / 聴いている途中に選んでも読み上げが続くこと。

## v1.7.3 (2026-12-24) 流すの1秒送り・スキップの長押しで残りを既読・読み上げの間を0.01秒に
- v1.7.0〜v1.7.2(Codex 移管)は開発ブランチにあり、この版には入っていない。
- 流す(index_beta.html): 1枚の秒数を1秒から選べる(設定は1・2・3・4・5・6・8秒)。1枚の秒数が2秒より短いときは、その秒数で既読にする(2秒のままだと1件も既読にならない)。次の1枚の画像を先に読む。
- 流す: 「⏭ スキップ」の0.6秒長押しで、表示中のカードと残りを既読(via=flow)にして終了画面へ。点数4以上(「+10分聴く」の対象)は、表示中のもの以外を残す。既読は端末の再送キューに控え、終了画面を離れたときに送る。それまでは「↩ まとめて既読 N件を取り消す」で全部戻せる(サーバーへ送る前なので行き違いが起きない)。終了画面のまま閉じたときは、次に開いたときに送る。押している間は自動送りを止める。
- 読み上げ(ui/tts.js): 自然に読み終えたあとの間を、見出し→本文・本文→次の見出し 0.5秒、文と文 0.1秒から、すべて0.01秒に(YouTube 要約の統合HTMLと同じ)。最初・次へ・再開・再試行・強制移動の cancel→100ms待ちは残す。所要時間の見積もりも合わせた。設定・管理画面の試し聴きも同じ間になる。
- テスト: ui_core / ui_admin は環境変数 XD_PLAYWRIGHT・XD_CHROME で場所を指定できる。ui_build.sh は Windows でも改行を LF で書く。
- DB・関数の変更なし。
- 実機(iPhone)での確認が要る項目: 声の間の聞こえ方と文の頭が抜けないこと / 長押しで文字選択やメニューが出ないこと / 1秒送りで画像が間に合うこと。

## v1.7.2 (2026-12-15) 投稿者の集計を「採点の系統」で比べる(M3・監査 M2)
- 目的: 採点を Codex へ移すと、`author_scoreboard` の基準(最新の scored 行のモデル名と完全一致)が切り替え直後に Codex の数日分だけになり、Codex のモデル名が替わるたびにも母集団が割れる。系統(Codex か Gemini か)で比べ、期間内でいちばん多い系統を基準にする(M3 監査 M2、越智さん承認 12/15)。
- DB(置換・追加): マイグレーション `20261215_012_scoreboard_family.sql`。`score_family(model)`(`codex:` で始まれば codex、ほかと空は gemini)を追加。`author_scoreboard` の基準を「期間内の scored 行でいちばん多い系統(同数は新しい方)・その系統の最新の scored 行のプロファイル版」に変更。rule 行を常に含め skipped を含めないこと、戻り値の形、判定(12件未満=hold、wilson_lo>=0.6 かつ昇格0=exclude_candidate)は 006 と同じ。権限も同じ(service_role のみ)。weekly_report は変更なし。
- Gemini の中でモデル名が替わった場合も、012 からは同じ母集団として数える(006 は分けていた)。
- `threshold_version` は上げない(監査 M1。区分の線は 4 のまま。採点者の違いは `scored_model` で分かる)。
- テスト: SQL 試験(tests/sql)に 012 の6項目を足し、B の「別モデル」を「別系統」に直した。この PC に Postgres が無いため**未実行**。代わりに本番で、元に戻す形の試し流しを2回行った。(1) 今のデータでは、新旧の結果が完全に同じだった(1,621人・除外候補44人)。(2) Codex の行を少数(12件)入れても母集団外になり、多数(15,000件・モデル名2種)入れると1つの母集団になり、Gemini の行が外れた。
- 本番反映: 2026-12-15 15:00 ごろ適用済み。適用後の結果は 1,621人・44人で、anon は実行できない。確認のときに `weekly_report()` を直接呼んだため、12/7 の週の週次レポートが 12/15 15:03 に今のデータで作り直された(警告・通知は無し)。

## v1.7.1 (2026-12-13) 要約を書き終えたあとに「前回取得分」の見出しを作り直す(M2・監査 M5)
- 目的: 取得の手順7(generate-digest-summary の last_run)は要約が付く前に見出しを作る。Codex の経路では要約が後から付くため、見出しが本文の先頭80字のままになる。PC のワーカーが要約を書き終えたあとに作り直す(設計 v1.1 の M2・D2 で越智さんが決定)。
- x-llm-jobs に `refresh_digest` を追加。最新の取得(fetch_runs)に新着があり、その取得分の投稿の要約(summarized_at)が今の last_run の見出し(digest_summaries.generated_at)より新しいときだけ、generate-digest-summary の last_run を cron の秘密で呼び直す(判定は `_shared/codex_jobs.ts` の `digestRefreshDecision`)。kill_switch 中は呼ばない。秘密の値は応答に出さない。呼び先の失敗は `{ok:false}` で返し、ワーカーは止めない。
- DB・設定・ほかの関数は変更なし。PC 側のワーカーは home-pc-workspace の `x-follow-list/x_codex_worker.py`(非公開)。
- テスト: 単体(codex_jobs に1件)、結合(codex.test.ts に refresh_digest の1手順。モックに関数どうしの呼び出しの記録を足した)が合格。
- v1.7.0 は 2026-12-13 17:30 ごろ本番へ反映済み(score-x-posts v2・summarize-x-post v9・admin-api v2・x-llm-jobs v1)。経路は gemini のまま。

## v1.7.0 (2026-12-13) 要約・採点を PC の Codex へ回す受け口(M1。既定は今までどおり Gemini)
- 目的: Gemini の前払い切れで止まらないよう、要約・採点を PC の Codex CLI(定額)へ回せるようにする(設計 v1.1・M0 実測 12/13)。読み下し・要点・画像の要約は Gemini のまま。
- DB(加算・x_tick の置換): マイグレーション `20261213_011_codex_jobs.sql`。x_posts に仮押さえ(`llm_lease_until`/`llm_lease_owner`)と Codex 専用の失敗回数・手放した時刻(`codex_sum_*`/`codex_score_*`)。記録の表 `llm_jobs`(llm_usage には入れない=費用ガード・警報・週次は Gemini だけを数える)。判定 `gemini_ok()` と、それを使うビュー `x_posts_gemini_sum`/`x_posts_gemini_score`、仮押さえ `llm_claim()`。設定 `llm_backend_x`(既定 gemini)・`llm_grace_minutes`(60)・`codex_score_batch`(10)・`codex_sum_batch`(1)・`codex_lease_minutes`(20)。Vault に `xd_pipeline_secret_pc`。x_tick は要約・採点の起動条件に `gemini_ok` を足す(gemini なら 006 と同じ)。
- 新関数 `x-llm-jobs`(PC 専用の秘密だけ。claim / submit / release / report / status)。問題文・答えの検査(ID の完全一致・本番と同じ上限・秘密の形の文字列)・書き戻し(自分の仮押さえが有効で未処理の投稿だけ)はサーバー側。Codex で2回失敗した投稿は手放して Gemini へ(共通の失敗回数は増やさない)。
- 変更: summarize-x-post・score-x-posts は定期の対象をビューから読む(手動の post_url 指定は今までどおり)。採点の前処理(重複の鍵・先行投稿の判定)を `_shared/scoring.ts` へ、要約の文面と分類を `_shared/summary_prompt.ts` へ移した(文面は一字一句同じ・x-llm-jobs と共用)。認証に呼び出し元 `pc`(x-llm-jobs でだけ照合)。admin-api に新しい設定キー(`llm_backend_x` はパスフレーズの再入力が必要)。build.sh はソースの `../_shared/<名前>.ts` と共通部品どうしの import を配備物で `./_<名前>.ts` に書き換える。
- テスト: 単体 268件(新規: codex_jobs 13件・auth 1件)、結合 64手順(既存)+ 10手順(新規 codex.test.ts)がすべて合格(Windows・Node 24・Deno 2.9)。SQL 試験(tests/sql)に 011 の項目を足したが、この PC に Postgres が無いため**未実行**。
- 本番の試し流し(巻き戻し付き)で、本番の x_posts.id が uuid(試験DB・モックは数値)だと分かり、`llm_claim` の戻り値を text に、x-llm-jobs の ID の扱いを文字列にした。モックの x_posts.id も uuid にした(数値を前提にした実装を試験で見つけるため)。
- 本番への反映は未実施(手順は RUNBOOK「追加: Codex 移管の受け口(v1.7.0)」)。反映しても `llm_backend_x='gemini'` のあいだは動きが変わらない。

## v1.6.0 (2026-11-05) 流すの一括既読・保留から流すへ移す
- DB(追加のみ): `bulk_read_skim(p_dry, p_include_high)` / `bulk_unread_skim(p_at)`(未読の流すを一括既読。既定は点数4以上=枠超え分を除く。15分以内なら取り消し)、`bulk_hold_to_skim(p_dry, p_scores)` / `bulk_undo_hold_to_skim(p_at)`(未読の保留のうち点数1・2を流すへ移す。点数の指定は必須・手動降格は動かさない・tier_initialは変えない・tier_assigned_atを現在時刻にして72時間の自動既読に直ちに掛からない)。マイグレーション 20261105_010_bulk_skim.sql。
- UI(index_beta.html): 今日タブに「✅ 流すを一括既読にする」、保留の一覧に「🌊 点数1・2を流すへ移す」。件数を確認してから実行し、取り消し帯を出す。
- 設計からの変更: 監査の③で `read_via='bulk_skim'` を予定したが、read_via に CHECK 制約があるため既存の `user` を使う(保留の一括既読と同じ。週次は read_user に数える。評価の分母には影響しない)。
- テスト: SQL ALL PASS、UI 243項目OK。

## v1.5.1 (2026-11-04) 聴くモード: 重要度の読み上げ廃止・点灯警告の撤去
- UI(index_beta.html): 冒頭の「重要度5。」読み上げを削除(手動昇格の「昇格した投稿です」は残す)。聴く画面上部の常設の赤い警告「画面を点灯したままにしてください…」を削除。サーバー側の変更なし。

## v1.5.0 (2026-11-02) PC取得の失敗を数秒でntfyへ通知
- DB(追加・置換): `fetch_report(kind, detail)`(公開キーで呼べる。種類は auth_expired / extension_not_connected / run_failed の3つだけ。同じ種類は360分に1回)、`notify_ops` に3種の日本語ラベル、`x_hourly` の「取得なし」警告を20→15時間へ短縮。マイグレーション 20261102_009_fetch_report.sql。
- PC側: `backend/pc/daily-x-fetch.ps1`(更新後の全文)と差分。取得スクリプトが失敗の種類を判別して `fetch_report` を呼ぶ。通知先のトピックはPCに置かない。PCへの反映は手動(backend/pc/README.md)。
- テスト: SQL 107件がすべて合格。

## v1.4.1 (2026-10-30) 保留の一覧から👍👎を外す
- UI(index_beta.html): 保留の一覧の行から👍👎ボタンを削除(「聴くへ戻す」のみ)。サーバー側の変更なし。

## v1.4.0 (2026-10-20) 👍👎フィードバック(第1段階: 記録して測る)
- UI(index_beta.html): 聴くモードの下を2段に(上段=👍もっと上げて/👎下げて、下段=前へ/止める/次へ)。「これは不要」は廃止。👍=+1を記録するだけ、👎=-1を記録して次へ(次へ=既読にして進む。5秒の取り消し付き。降格はしない)。同じボタンの再押下で取り消し。聴くモードの「前へ」(ひとつ前の記事へ。今日の要点・保留の見出しには戻らない)。流すモードにも👍👎(保留の一覧には置かない)。点数バッジの横に「あなた: N」。週次タブに「AIとのずれ」(30件未満は暫定)。端末キュー(FeedbackQueue)で通信失敗時は再送。
- DB(追加のみ): `post_feedback` 表(anon直接アクセス不可)、`feedback_set(url,value,surface)`、`feedback_list(days)`、`feedback_report(days)`。マイグレーション 20261020_008_feedback.sql。
- 採点・区分・閾値・関心プロファイルは変更しない(第2段階で別途設計)。
- テスト: SQL 101件、ui_core 232項目。ui_adminの⑬(答え合わせ回数)は今回の変更前から間欠的に失敗する(タイミング依存)。

## v1.3.0 (2026-10-17) 流すモードに「スキップ」
- UI(index_beta.html): 流すの操作を2段に。上段に全幅(76px)の「⏭スキップ(次へ)」、下段は前へ/止める/これ聴く。スキップは待たずに次へ進み、表示したカードを既読にする(既読なら何もしない・最後なら終了画面・一時停止中も可)。サーバー側の変更なし。
- テスト: ui_core 234項目、ui_admin 129項目がすべて合格(高さ667pxでの収まり・連打を含む)。

## v1.2.0 (2026-10-12) 聴くモードの画像表示・タイトルのリンク
- UI(index_beta.html): 聴くカードに画像を表示(1枚目を大きく=最大で画面の約40%、2枚目以降はサムネイルで切り替え)。画像のあるカードだけカード欄を約62%・操作ボタンを約38%にする(ボタンは52px以上)。画像タップはアプリ内の全画面表示(再生は続く)。タイトルはXの投稿へのリンク(タップで読み上げを中断=続きから再生可・既読にしない)。画像は https のみ、リンクは x.com/twitter.com のみ。読み込み失敗は枠ごと消す。次カードの1枚目を先読み。
- サーバー側の変更なし。テスト: ui_core 226項目、ui_admin 129項目。

## v1.1.0 (2026-10-09) 流すの操作追加・保留の一括既読
- UI(index_beta.html): 流すに「⏮前へ」「⏸止める/▶再開」を追加(戻ったカードは既読のまま。「これ聴く」で未読へ戻して昇格)。保留一覧に「✅保留をすべて既読にする」(確認あり・8秒の取り消し帯)。保留の見出しは、既読が混じるとき「保留 N件(未読M件)」。
- DB(追加のみ): `bulk_read_hold(p_dry)`(未読の保留を日付に関係なく全件既読。read_via=user)、`bulk_unread_hold(p_at)`(15分以内の一括分だけ未読へ戻す)。マイグレーション 20261009_007_bulk_hold.sql。
- テスト: SQL 89件、ui_core 211項目、ui_admin 129項目、単体255件がすべて合格。

## v1.0.0 (2026-10-06) 仕様v11の実装
- DB: 基盤(設定・使用量・月次集計・モデル状態/自動切替・費用ガード・通知・管理認証・Vault)、採点/区分/読み下し列、score_runs、post_scores、tier_batches、score_labels、digest_daily/week、weekly_reports。
- Edge Functions: 共通Gemini部品(モデル解決・使用量記録・費用ガード・自動切替)、summarize-x-post(時間予算・ロック・認証)、score-x-posts(新)、generate-digest-summary(今日の要点/今週の流れ追加)、admin-api(新)、model-health(新)、TI系3本(共通部品へ差し替え)。
- UI: index_beta.html(聴く/流す/一覧・今日/週次/費用/設定・答え合わせ)、読み上げ品質(ui/tts.js)。
- 運用: cron(x_tick 5分、x_hourly、x_daily、x_weekly)。旧cronは残置。
