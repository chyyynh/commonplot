<div align="center">

# commonplot core

**[commonplot.co](https://www.commonplot.co) 背後的內容處理引擎**

[![License: PolyForm Noncommercial](https://img.shields.io/badge/License-PolyForm%20Noncommercial-orange.svg)](LICENSE.md)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Website](https://img.shields.io/badge/commonplot.co-live-00c853)](https://www.commonplot.co)

[English](README.md) | [繁體中文](README.zh-TW.md)

</div>

一個 Cloudflare Worker，把連結、訂閱來源和上傳的檔案變成可閱讀的 Resource。
它讀取來源，認出那是什麼（論文的 DOI、影片的頻道、貼文的作者），把內容以文件樹
存進 Postgres，再產生以它為基礎的東西：entity、翻譯和搜尋索引。

這個 repo 也放了給 Claude 用的 [commonplot plugin](plugins/commonplot)。

## 來源

| 輸入 | 怎麼讀 |
| --- | --- |
| 網頁 | 抓取後用 Defuddle 取出正文；回應 403 或抓回來是空的，就改用無頭瀏覽器開 |
| PDF（連結或上傳） | Mistral OCR 讀出正文、表格、公式和參考文獻；小型 container（pdf.js）畫出圖和封面 |
| 論文 | 用 DOI、arXiv 或 OpenAlex 識別碼找到，或用 PDF、網頁上印的資訊去查；書目來自 OpenAlex，查不到就用 doi.org；內容讀自 PDF：手上那份、arXiv 的，或 OpenAlex 的 |
| 上傳的圖片 | 由模型描述畫面，並抄下圖中的文字 |
| X | 貼文或長文，連同媒體和引用的貼文，來自 FxTwitter |
| YouTube | Data API 的影片資料、說明欄裡的章節，以及字幕 |
| LessWrong | 用 GraphQL 取得文章的 Markdown |
| Discourse | 主題的第一篇，不含回覆 |

monitor 會自動帶進新內容，來源是 RSS、Atom、JSON Feed、YouTube 頻道和 X 帳號。

## 運作方式

```mermaid
flowchart TD
  monitors["Monitor<br/>由 cron 檢查"] --> admit
  web["App<br/>連結或上傳的檔案"] --> admit
  resync["Resync<br/>已有的 Resource"] --> admit

  admit["admitRequests<br/>同一個目標只跑一次"] --> acquire

  subgraph run["ResourceProcessingV2Workflow"]
    acquire["讀取來源"] --> judge["判斷內容、存好圖片"]
    judge --> write["寫入 Resource<br/>和還沒做的工作"]
  end

  judge -. "monitor 帶來、<br/>品質太低的內容" .-> rejected["不收"]
  write --> pg[("Postgres")]
  write --> entities["Entity"]
  write --> translations["翻譯"]
  write --> queue["搜尋向量<br/>Queue → Vectorize"]
  write --> file["App 替匯入的人<br/>存好"]
```

1. **收件。** 所有要求都經過 `admitRequests`，要同一個東西的要求共用一次處理。
   每個步驟會自己重試；整次處理還是失敗，就不再重來。
2. **讀取。** 由 `src/acquire/index.ts` 裡第一個認得網址的 extractor 讀取，都不認得就當成網頁。
3. **判斷。** 只呼叫一次分類模型 Jev，問完所有選擇題：這是哪種頁面、
   哪些段落是網站加在文章前後的；如果是 monitor 帶來的，再問值不值得留。語言直接從文字判斷，不用呼叫模型。
4. **寫入。** 同一個 transaction 存好內容、識別碼、連結，並為每件要做的 entity 或翻譯
   記一列，處理中途中斷也不會漏掉。使用者存的連結在第 3 步之前就先寫入，圖片先用原網站的，
   馬上就能讀；判斷完、圖片存好之後再寫一次。很短的網頁可能是機器人驗證，所以先判斷才寫。
5. **後續。** entity、翻譯、搜尋向量和存檔各自進行，其中一個失敗，不影響 Resource 和其他工作。

貼文或 linkpost 分享的內容如果已經是 Resource，就會連過去；還不是的話，不會自動帶進來。

**每五分鐘**，cron 會檢查到期的 monitor、重跑失敗或中斷的 entity 與翻譯（最多五次）、
結束太久沒動靜的要求，並合併其實是同一個的 entity。

**有人需要時**，app 透過 service RPC（`src/index.ts`）呼叫四個方法。Core 不管帳號、
方案和計費，誰可以用由 app 決定。

| 方法 | 做什麼 |
| --- | --- |
| `acquire` | 讀一個連結，或重讀一個 Resource。app 可以帶自己的要求 id，之後用它查進度。 |
| `derive` | 翻譯一個 Resource，或重找它的 entity。 |
| `remove` | 刪除一個 Resource，連同它的圖片和向量。 |
| `search` | 找出和一段文字，或和其他 Resource 相近的內容。 |

翻譯支援繁體中文、英文和日文。只有 monitor 帶來的內容會自動翻譯，而且只翻成繁體中文。

## 模型

| 工作 | 模型 | 經由 |
| --- | --- | --- |
| 翻譯、讀圖 | DeepSeek Flash | AI Gateway 上的 OpenRouter |
| 選擇題 | Jev | AI Gateway |
| 搜尋向量 | bge-m3 | Workers AI |
| 找出名稱 | GLiNER 2.5 | Fastino |
| PDF | Mistral OCR | Mistral |

模型名稱寫在呼叫它的程式裡。門檻值是用特定版本量出來的，改 Jev 的問題或模型時要重新量；
品質那一題可以用 `scripts/quality-eval.mjs` 量。

## 目錄

```
src/
├── index.ts     app 能呼叫的功能、cron 和 Queue
├── contracts/   schema 與純規則，app 的程式也會 import：kind、URL、Markdown、語言
├── acquire/     每個來源一個檔案；paper/ 找出論文與書目，pdf/ 讀 PDF 和畫圖
├── judge/       問 Jev 的問題
├── ingest/      要求，以及把要求變成 Resource 的 Workflow
├── derive/      entity 和翻譯
├── monitors/    feed、YouTube 頻道和 X 帳號
├── search/      向量、Queue consumer、檢索和回填
├── store/       資料庫連線，以及 Resource 的寫入和查找
└── lib/         模型呼叫、抓網頁、存圖片、有上限的 HTTP、步驟重試
containers/
└── pdf-render/  畫出 PDF 的圖和封面
scripts/         對真的資料庫做檢查
```

`contracts/` 不 import `src/` 的其他部分。

### 新增一個來源

1. 在 `src/acquire/` 寫一個 extractor，加進 `src/acquire/index.ts` 的 `URL_EXTRACTORS`。
   它回傳 `types.ts` 裡的 `AcquiredResource` 或 `PlatformResource`。
2. 如果來源的內容有自己的 id，把平台名稱加進 `src/contracts/resource-kinds.ts`，
   網址格式加進 `src/contracts/resource-url.ts`，資料庫的 CHECK constraint 也要加上這個名稱。
3. 如果新內容沒有 feed 可以訂閱，在 `src/monitors/` 加一種讀法，
   並在 `monitors` 表加一個欄位，記它要讀什麼。

判斷、寫入和後續工作都不用改。

### 開發

- 用 `pnpm run typecheck` 檢查型別。`pnpm lint` 需要的共用設定只在 commonplot 自己的 repo 裡。
- `scripts/check-sql-schema.mjs` 拿跑過 migration 的資料庫，檢查每一句 SQL 能不能執行；
  `scripts/check-persist-replay.mjs` 確認寫兩次和寫一次的結果相同。兩個都要給 `DATABASE_URL`。
- Workflow 重跑時，做完的步驟會直接用存下來的結果。步驟的回傳格式改了，
  就把步驟名稱的版本加一（`…-v2` 改成 `…-v3`）。
- 每次處理會記一行 `ingest_run` log，包含結果和每一步的耗時。

## 自架

Core 是 commonplot 的一部分，不能單獨運作。資料庫的 schema、migration 和 app 都沒有公開，
所以要自己補上 SQL 用到的資料表。Core 不認得使用者：誰要求了什麼由你的 app 記錄，
每個請求的 id 也由它取名。

想在請求完成時收到通知，就在你的 app 開一個有 `requestsFulfilled(requestIds)` 的
Worker entrypoint，綁定成 `EVENTS`。不需要的話，把 `cloudflare.config.ts` 裡的這個綁定拿掉，
改成自己讀 `resource_requests`。

另外需要 Cloudflare 帳號、PostgreSQL 和 Docker（部署時用來建 container）。

1. **建立 `cloudflare.config.ts` 用到的資源**，並換成你自己的名稱和 id：
   - 指向你資料庫的 Hyperdrive
     ```bash
     pnpm exec cf hyperdrive create --body '{"name":"commonplot-db","origin":{"scheme":"postgres","host":"…","port":5432,"database":"…","user":"…","password":"…"}}'
     ```
   - R2 bucket，以及搜尋用的 Queue 和它的 dead-letter Queue
   - 給 bge-m3 用的 Vectorize index（1024 維、cosine），並在寫入任何向量之前，先建好
     `role`、`kind`、`published_at` 的 metadata index（[runbook](CORPUS_VECTORS_RUNBOOK.md)）
   - 兩個 AI Gateway：`core-ingest`，以及存了你的 OpenRouter key 的 `product-ai`
2. **設定 secret**
   ```bash
   pnpm exec cf workers secrets update <NAME> --worker newsence-core --type secret_text --text <value>
   ```

   | Secret | 用途 |
   | --- | --- |
   | `MISTRAL_API_KEY` | 讀 PDF，按頁計費 |
   | `OPENALEX_API_KEY` | 論文的書目、參考文獻和 PDF |
   | `YOUTUBE_API_KEY` | 影片資料 |
   | `FASTINO_API_KEY` | 找出 entity 的名稱 |
3. **部署**
   ```bash
   pnpm install
   pnpm exec cf deploy
   ```

在本機執行用 `pnpm dev`。

## 在 Claude 或 ChatGPT 裡使用 commonplot

commonplot 的 MCP server 在 `https://www.commonplot.co/api/mcp`（用 commonplot
帳號登入）。[plugin](plugins/commonplot) 另外附上 skill，告訴助理什麼時候該用它。
說明：[docs.commonplot.co](https://docs.commonplot.co/user/chatgpt-and-claude/)。

## 授權

引擎以 [PolyForm Noncommercial License 1.0.0](LICENSE.md) 公開原始碼：個人、研究、教育與非營利用途可以免費使用，不允許商業用途。
[plugin](plugins/commonplot) 採用 [MIT](plugins/commonplot/LICENSE)。
