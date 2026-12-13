// 要約の問題文と分類(summarize-x-post の原本から一字一句そのまま移した。外部依存なし)。
// summarize-x-post(Gemini)と x-llm-jobs(Codex)が同じ文面を使う。

export const SUMMARY_PROMPT = `あなたはX(Twitter)の投稿を要約する専門家です。次の投稿を読んで、日本語で以下の2つを作成してください。

1. gist: 「結局何の話か」が一目でわかるテーマ一言（15〜30字程度）。投稿者の相槌・感想コメントではなく、引用元記事や話題の主旨を掴んでください（例:「これは有料でUdemyで出すやつでしょ」ではなく「Google Workspace時短術の記事に『有料級』との反応」）。
2. summary: 2〜3文の「要するに」説明。本文を読まなくても要点がわかる文章。

必ず次のJSON形式のみで出力してください（前置きや説明文は不要）:
{"gist": "...", "summary": "..."}`;

// 短い英語投稿向け: 要約(意訳・言い換え・説明の追加)ではなく直訳のみを行う。
// 短い投稿を長く水増しして翻訳することを防ぐための専用プロンプト。
export const SHORT_EN_PROMPT = `あなたはX(Twitter)の短い英語投稿を日本語に翻訳する専門家です。次の投稿を、説明や背景を付け足さずに直訳してください。意訳・要約・解釈の追加はせず、原文の情報量をそのまま保った自然な日本語にしてください。

必ず次のJSON形式のみで出力してください（前置きや説明文は不要）:
{"gist": "直訳した日本語。30字程度に収まればそのまま、長ければ末尾を自然に短縮したもの", "summary": "直訳した日本語の全文"}`;

// 本文と添付画像を両方踏まえて要約するプロンプト。
// 本文が短い/ない場合は画像から読み取れる情報を中心にするよう指示する。
export const IMAGE_PROMPT = `あなたはX(Twitter)の投稿を要約する専門家です。次の投稿本文と添付画像を踏まえて、日本語で以下の2つを作成してください。本文が短い、または本文だけでは話の内容がわからない場合は、画像から読み取れる情報(写真の被写体、スクリーンショットの文面、グラフの傾向など)を中心にまとめてください。

1. gist: 「結局何の話か」が一目でわかるテーマ一言（15〜30字程度）。
2. summary: 2〜3文の「要するに」説明。画像を見なくても要点がわかる文章にしてください。

必ず次のJSON形式のみで出力してください（前置きや説明文は不要）:
{"gist": "...", "summary": "..."}`;

// 投稿本文を4種類に分類する。
// - empty: 本文なし
// - short_ja: 短い日本語投稿。画像がなければそれ自体が一目で読める分量なのでGeminiには渡さず原文をそのまま採用(コストゼロ)。
// - short_en: 短い英語投稿。直訳のみ行う。
// - long: 上記以外(長文・記事引用・スレッド等)。従来通りgist+summary要約を行う。
export function classifyContent(content: string): "empty" | "short_ja" | "short_en" | "long" {
  const trimmed = (content ?? "").trim();
  if (!trimmed) return "empty";
  const hasKana = /[぀-ヿ]/.test(trimmed); // ひらがな/カタカナを含む＝日本語主体とみなす
  const noWhitespace = trimmed.replace(/\s/g, "");
  const asciiLetters = (trimmed.match(/[A-Za-z]/g) ?? []).length;
  const isMostlyAscii = noWhitespace.length > 0 && asciiLetters / noWhitespace.length > 0.6;

  if (hasKana && trimmed.length <= 40) return "short_ja";
  if (!hasKana && isMostlyAscii && trimmed.length <= 150) return "short_en";
  return "long";
}

// 画像解析は、画像があって、かつ本文だけでは情報が不十分(empty/short_ja/short_en)な場合のみ行う。
// 本文が長い(long)場合は本文だけで要約が完結するので画像解析はスキップしてトークンを節約。
export function needsImageAnalysis(kind: string, hasImages: boolean): boolean {
  return hasImages && kind !== "long";
}

// 原本の callGemini 内のプロンプト組み立てと同一。
export function buildFullPrompt(
  promptTemplate: string,
  authorHandle: string,
  authorName: string,
  content: string,
): string {
  return `${promptTemplate}\n\n投稿者: ${authorName} (${authorHandle})\n本文:\n${content || "(本文なし。画像のみの投稿)"}`;
}
