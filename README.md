# Inkvault 墨庫

**Cloudflare 上的私人 Markdown 筆記＋雲端硬碟（D1 儲存、WebDAV）**——整套跑在 **Cloudflare Workers 免費方案**的單一 Worker 上。

Inkvault 由兩個開源專案深度合併而成：

- **[notetion](https://github.com/transfermer/notetion)**（MIT，© 2026 transfermer）：專注寫作的 Markdown 筆記本——即時預覽、全文搜尋、Wiki 連結、離線編輯、多裝置同步、MCP、公開分享、備份。本專案以它為基礎（Worker + 靜態資源、Hono/TypeScript 後端、Preact + Vite 前端）。
- **[d1-driver](https://github.com/heartnathan/d1-driver)**：把檔案以 512 KiB BLOB 區塊存進 D1 的雲端硬碟，支援分塊上傳與完整 WebDAV 伺服器。本專案把它的儲存層、硬碟 API 與 WebDAV 伺服器改寫成 TypeScript／Hono 路由，併入同一個 Worker。

> 介面語言：正體中文（zh-TW）與英文，可在側邊欄切換。

---

## 功能

### 筆記（來自 notetion）
CodeMirror 6 編輯器、雙欄／分割預覽、大綱、專注與打字機模式、資料夾、#標籤、Wiki 連結與反向連結、知識圖譜、KaTeX、Mermaid、版本歷史、垃圾桶、FTS5 全文搜尋（含中文）、可選 Workers AI 語意搜尋、PWA 離線、SyncHub 即時同步、待辦／提醒（Telegram／Slack 機器人）、公開分享、匯出、MCP／API 金鑰（預設關閉）。

### 雲端硬碟（來自 d1-driver，全面整合）
- 在同一個介面切換 **筆記 ⇄ 雲端硬碟**（側邊欄頂端的切換鈕；手機版底部的「硬碟」分頁）。
- 拖放上傳、多檔上傳、**分塊上傳**（每塊 4 MiB、顯示進度、自動重試），單檔上限預設 50 MB（`DRIVE_MAX_FILE_MB`）。
- 資料夾、重新命名、移動、複製、刪除；格狀／清單檢視；圖片、影片、音訊、文字檔預覽。
- 下載採串流輸出並支援 HTTP Range（影片可拖曳進度），不會把整個檔案載入記憶體。
- **分享檔案**：在檔案詳情按「建立連結」得到**直鏈** `/d/<代碼>/<檔名>`，開啟就是檔案本身（沒有中間頁），可直接放進 Markdown：圖片、影片、音訊會直接顯示，影片可拖進度（支援 Range），加 `?dl=1` 則強制下載。面板有「複製」與「複製 Markdown」。**密碼與到期日都是選填**；設了密碼的連結在瀏覽器會先要求輸入密碼，因此無法嵌入其他網頁。改名或移動不影響連結，「停止分享」或刪檔後連結即失效；只會公開這一個檔案，HTML／SVG 等可能執行程式的檔案一律以下載方式提供。
- **WebDAV 伺服器** `/dav/`：OPTIONS、PROPFIND、PROPPATCH、GET、HEAD、PUT、MKCOL、DELETE、MOVE、COPY、LOCK、UNLOCK。

### 筆記 × 硬碟
- **附件**：編輯器工具列的 📎 按鈕、貼上、或把檔案拖進編輯器即可上傳。圖片／影片／音訊會直接內嵌，其他檔案插入下載連結。已取消 notetion 原本 5 MB 的附件上限（改用分塊上傳）。
- 所有筆記的附件都存放在硬碟的同一個資料夾 **`/筆記附件/`**（不會為每則筆記另建資料夾），同名檔案自動改名為「名稱 (2).副檔名」，不會覆蓋；在硬碟畫面裡看得到、也能管理。
- **穩定的引用方式**：筆記以檔案的永久 id 引用附件——`/api/drive/file/<uid>/<檔名>`。在硬碟中**重新命名、移動、覆寫**（含透過 WebDAV）都不會讓筆記失效。
- 硬碟會標示「被 N 則筆記使用」，並可列出、跳到那些筆記；**刪除仍被引用的檔案會被拒絕（HTTP 423）**，網頁介面會再次確認後才強制刪除；WebDAV 用戶端則直接收到 423。
- **公開分享**的筆記會正常顯示附件：分享頁把附件網址改寫成 `/s/<slug>/f/<uid>/…`，只會提供該筆記實際引用的檔案；設有通行碼的分享，輸入通行碼後附件才會載入。（notetion 原本的分享頁其實無法顯示附件，因為附件網址需要登入；現在可以了。）

### 備份
- **備份到內建雲端硬碟**：把所有筆記、資料夾、標籤打包成 gzip JSON，存到硬碟的 **`/筆記備份/`**，不需任何設定，保留最新 30 份（`DRIVE_BACKUP_KEEP`），較舊的自動刪除。
- **預設為手動**：在「備份」視窗按 **立即備份**。也可在同一處把「自動備份」設為 **每日**（UTC 03:17）或 **每週**（每週日 UTC 03:17）；設回「關閉（僅手動）」即停止自動備份。視窗裡也有開啟備份資料夾的按鈕。
- 原本的 **外部 WebDAV／S3 備份**保留為選用功能（需設定 `BACKUP_ENCRYPTION_KEY`）。

### 同一組帳號密碼
網頁介面（筆記與硬碟）使用 notetion 的 session 登入；WebDAV 與硬碟 API 也接受 HTTP Basic，**帳密都是 `ADMIN_USERNAME` / `ADMIN_PASSWORD`**（兩者都是 secret、沒有預設值，常見名稱如 `admin` 會被拒絕）。Basic 驗證失敗同樣計入登入限流（同一 IP 15 分鐘內失敗 8 次即暫時封鎖，WebDAV 與登入頁一起封鎖）。d1-driver 的 `AUTH_USER` / `AUTH_PASSWORD` 已移除。

---

## 架構

| 層 | 內容 |
| --- | --- |
| Worker | 單一 Cloudflare Worker（`worker/index.ts` → `worker/app.ts`，Hono） |
| 前端 | Preact + Vite + CodeMirror 6（`src/`），以 Workers 靜態資源提供 |
| D1 `DB`（`inkvault-db`） | 帳號、session、筆記、資料夾、標籤、設定、版本、分享、備份設定與紀錄、登入限流（`migrations/`） |
| D1 `DRIVE_DB`（`inkvault-drive`） | 硬碟：`nodes`（中繼資料＋永久 uid）、`chunks`（512 KiB BLOB）、`note_refs`（筆記→檔案引用）（`drive-migrations/`） |
| Durable Objects | `SyncHub`（即時同步）、`CredentialVault`（已停用，保留以相容 DO migration） |
| 其他 | Queues `embedding-queue`、Workers AI（選用） |

**為什麼用兩個 D1 資料庫？** 免費方案每個 D1 資料庫上限 500 MB。把檔案區塊放在獨立的 `inkvault-drive`，筆記資料庫就不會被大檔案擠爆，硬碟也能用滿自己的 500 MB（免費方案最多 10 個資料庫）。已移除 KV `FILES_KV`。

### 路由

| 路徑 | 說明 |
| --- | --- |
| `/api/auth/*`、`/api/notes`、`/api/folders`… | notetion 原有 API（session） |
| `/api/drive/list?path=`、`/dirs`、`/usage` | 硬碟列表／資料夾／用量 |
| `/api/drive/upload-init` → `/upload-piece?id=&seq=` → `/upload-finish` | 分塊上傳（每塊 ≤ 4 MiB；上傳期間檔案隱藏，完成後原子地換上） |
| `/api/drive/attach-init` | 筆記附件上傳（伺服器決定 `/筆記附件/…` 路徑） |
| `/api/drive/file/:uid[/:name]` | 以永久 id 讀取檔案（Range、ETag） |
| `/api/drive/download?path=`、`/node/:uid`、`/mkdir`、`/delete`、`/move`、`/copy`、`/upload-abort` | 其他硬碟操作 |
| `/dav/*` | WebDAV（HTTP Basic） |
| `/api/backups/run-drive`、`PATCH /api/backups/configs/:id` | 立即備份到硬碟／開關備份 |
| `/s/:slug`、`/s/:slug/f/:uid/:name` | 公開分享頁與其附件 |
| `/d/:slug/:name`、`/d/:slug` | 公開分享的硬碟檔案（直鏈）（`/api/drive/share`、`/unshare`、`/shares` 管理） |

### 免費方案限制的對應
- 每次請求 10 ms CPU、50 次 D1 查詢、請求大小上限：上傳一律分塊（每塊 4 MiB＝8 列 × 512 KiB，一個 batch 寫入）；下載每次查詢讀 4 個區塊並串流輸出；WebDAV PUT 以串流方式邊讀邊寫入區塊。
- 單檔上限預設 50 MB（下載 50 MB ≈ 25 次查詢）。

---

## 本機開發

```sh
NPM_CONFIG_GLOBAL=false npm install
cp .dev.vars.example .dev.vars        # 第一次：然後修改密碼
npm run types                         # 產生 worker-configuration.d.ts
npm run db:migrate:local              # 兩個本機 D1 都套用 migration
npm run dev                           # http://localhost:5173
```

以 `.dev.vars` 裡的帳密登入。第一次成功登入會建立唯一的管理員帳號，並建立兩則入門筆記（正體中文＋英文）。

| 指令 | 用途 |
| --- | --- |
| `npm run dev` | Vite + 本機 workerd（D1/DO 皆模擬，狀態在 `.wrangler/`） |
| `npm run build` | 正式建置 |
| `npm run preview` | 在本機 workerd 執行建置結果 |
| `npm test` | 單元／整合測試（Node 內建 sqlite 模擬 D1，套用真正的 migration） |
| `npm run typecheck` | `src/` 與 `worker/` 型別檢查 |
| `npm run db:migrate:local` / `db:reset:local` | 本機 migration／重設 |
| `sh scripts/smoke-test.sh` | 對本機伺服器做端對端測試（硬碟 API、WebDAV、附件、分享、備份、限流） |

煙霧測試：

```sh
npm run build && npm run db:reset:local
npx vite preview --port 8788 &
B=http://localhost:8788 ADMIN_USERNAME=<.dev.vars 的用戶名> ADMIN_PASSWORD=<.dev.vars 的密碼> sh scripts/smoke-test.sh
```

---

## 部署

### 方式 A：本機 wrangler

1. `npx wrangler login`
2. 建立兩個資料庫，把 id 填入 `wrangler.jsonc`（`d1_databases` 裡的兩個 `TODO(deploy)`）：
   ```sh
   npx wrangler d1 create inkvault-db
   npx wrangler d1 create inkvault-drive
   ```
3. 建立 Queue：`npx wrangler queues create embedding-queue`
4. 套用 migration：
   ```sh
   npx wrangler d1 migrations apply inkvault-db --remote
   npx wrangler d1 migrations apply inkvault-drive --remote
   ```
5. `npx wrangler secret put ADMIN_USERNAME` 與 `npx wrangler secret put ADMIN_PASSWORD`（**沒有預設用戶名**，兩者都必須設定；`admin`、`administrator`、`root`、`user`、`test`、`guest`、`inkvault` 會被拒絕，未設定或用了這些名稱時網頁、硬碟 API 與 WebDAV 一律無法登入）
6. （選用，只有外部 WebDAV/S3 備份需要）`openssl rand -base64 48` → `npx wrangler secret put BACKUP_ENCRYPTION_KEY`
7. `npm run deploy`

### 方式 B：Cloudflare 控制台＋Git 匯入（不需本機登入）

Inkvault 是 **Worker（含靜態資源）**，不是 Pages 專案，請用 *Workers & Pages → Create → Import a repository*（Workers Builds）。

1. **建立資源**（控制台 → Storage & databases）
   - **D1** → Create database `inkvault-db` → 複製 *Database ID*
   - **D1** → Create database `inkvault-drive` → 複製 *Database ID*
   - **Queues** → Create queue `embedding-queue`（Worker 綁定它，不存在會部署失敗）
2. **把兩個 ID 填入 `wrangler.jsonc` 並推送到 Git**
   - `d1_databases[0].database_id` ← `inkvault-db` 的 ID
   - `d1_databases[1].database_id` ← `inkvault-drive` 的 ID
   （ID 不是機密，提交到 repo 沒問題。）
3. **匯入 repository**
   - Workers & Pages → Create → *Import a repository* → 選 repo、分支 `main`
   - Worker 名稱必須等於 `wrangler.jsonc` 的 `"name"`：`inkvault`
   - Build command：`npm run build`
   - Deploy command：
     ```
     npx wrangler d1 migrations apply inkvault-db --remote && npx wrangler d1 migrations apply inkvault-drive --remote && npx wrangler deploy
     ```
     （每次部署自動套用新的 migration，已套用的會略過。）
   - 若出現 `vite: not found`，代表沒裝 devDependencies：加建置變數 `NODE_ENV=development`，或把 Build command 改成 `npm install --include=dev && npm run build`。
4. **設定 Secret**（Worker → Settings → *Variables and Secrets* → 類型選 **Secret**）
   - `ADMIN_USERNAME`——必填，自訂用戶名（無預設；`admin` 等常見名稱會被拒絕）
   - `ADMIN_PASSWORD`——必填
   - `BACKUP_ENCRYPTION_KEY`——只有外部 WebDAV/S3 備份需要
   - 一般變數 `DRIVE_MAX_FILE_MB`、`DRIVE_BACKUP_KEEP`、`ENABLE_MCP_OAUTH` 請在 `wrangler.jsonc` 的 `vars` 修改（每次部署會重新套用）
5. **重新部署並驗證**：開 `https://inkvault.<你的子網域>.workers.dev`，檢查 `/api/health`，用 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 登入。Cron 會隨部署自動註冊，且只佔用 **1 個** cron 觸發器（免費方案每個帳號上限 5 個）：預設每日 UTC 03:17 一次，提醒與每日待辦摘要在這同一時間送出；備份與清理預設關閉，要在「備份」視窗開啟自動備份或「每日自動清理」才會一併執行（每週備份在週日的這一次）。從舊版升級時，部署後舊的 3 個觸發器會被這 1 個取代。若要提醒準時到分鐘，可把 `wrangler.jsonc` 的 `"17 3 * * *"` 換成 `"* * * * *"`，仍然只佔 1 個。內建硬碟備份預設為手動（「備份」視窗按「立即備份」），需要時再於同一處開啟每日或每週自動備份。

只用控制台建立資料表的替代方式：在 D1 → `inkvault-db` → *Console* 貼上 `migrations/0001_schema.sql`；在 `inkvault-drive` 貼上 `drive-migrations/0001_schema.sql`（每個資料庫只有一個 SQL 檔）。建議還是用上面的 migration 指令（會記錄套用狀態）。

**已部署過的升級**：兩個 SQL 檔裡每一句都是 `IF NOT EXISTS`，所以照常重新部署並執行上面兩個 `migrations apply` 即可，已有的資料表與資料不受影響，只會補上缺少的部分（例如硬碟分享用的 `file_shares`）。

---

## WebDAV 用戶端設定

網址：`https://<你的網域>/dav/`，帳號密碼＝`ADMIN_USERNAME` / `ADMIN_PASSWORD`。

- **rclone**
  ```sh
  rclone config create inkvault webdav url=https://inkvault.<sub>.workers.dev/dav/ vendor=other user=admin pass=$(rclone obscure '你的密碼')
  rclone ls inkvault:
  rclone copy ./照片 inkvault:照片 --transfers 2
  ```
  （單檔上限 50 MB；大量上傳建議 `--transfers 2` 以免觸發限制。）
- **macOS Finder**：前往 → 連接伺服器（⌘K）→ `https://inkvault.<sub>.workers.dev/dav/` → 輸入帳密。
- **Windows 檔案總管**：本機 → 新增網路位置 → `https://inkvault.<sub>.workers.dev/dav/`。Windows 內建 WebClient 對 Basic 驗證只允許 HTTPS（workers.dev 已是 HTTPS），且預設單檔上限約 50 MB（登錄機碼 `FileSizeLimitInBytes`）。也可以用 RaiDrive、Cyberduck、WinSCP 等。
- **iOS / Android**：Documents by Readdle、Solid Explorer、FE File Explorer 等支援 WebDAV 的 App。

注意：
- 鎖定（LOCK）是無狀態的假鎖，只為讓 Finder／Office 把資料夾視為可寫。
- `PROPFIND Depth: infinity` 會被拒絕（RFC 4918 允許）。
- 刪除仍被筆記引用的檔案或含此類檔案的資料夾，會回傳 **423 Locked**；請先在筆記中移除引用，或在網頁介面強制刪除。移動與重新命名不受影響。
- 瀏覽器版 WebDAV App 需要 CORS：設定變數 `DAV_CORS_ORIGINS`（`*` 或以逗號分隔的來源）。

---

## 已知限制
- 單檔上限預設 50 MB（`DRIVE_MAX_FILE_MB`，最高建議 100，受限於 Workers 請求大小與每次請求 50 次 D1 查詢）。
- 硬碟總容量受 `inkvault-drive` 資料庫 500 MB（免費方案）限制。
- 筆記引用只追蹤**目前內容**；只在舊版本快照中出現的附件不算被引用，刪除後還原舊版本會看到失效的連結。垃圾桶中的筆記仍算引用（因為可還原）。
- 內建備份只包含筆記文字與結構；附件本來就在硬碟中，不會重複備份。外部 WebDAV/S3 備份同樣只含筆記。
- 硬碟是單一使用者（與 notetion 的單一管理員設計一致）。

## 待辦、提醒與聊天機器人、MCP
沿用 notetion 的功能與設定方式（Telegram／Slack 機器人的 Secret、`/inkvault` Slack 指令、`ENABLE_MCP_OAUTH=true` 啟用 MCP 等），細節請見程式碼中的 `worker/bots.ts`、`worker/mcp.ts` 與原專案說明。

---

## English summary

Inkvault is a private Markdown notepad **plus** a cloud drive in one Cloudflare Worker (Workers Free plan). It merges
[notetion](https://github.com/transfermer/notetion) (MIT, © transfermer — notes app, the base of this repo) with
[d1-driver](https://github.com/heartnathan/d1-driver) (D1 chunked file storage + WebDAV server), ported to TypeScript/Hono.

- Notes in D1 `DB` (`inkvault-db`); drive in a separate D1 `DRIVE_DB` (`inkvault-drive`) because each free D1 database caps at 500 MB. No KV.
- Drive view in the app (switch Notes ⇄ Drive), chunked drag-and-drop uploads, folders, move/rename/copy/delete, previews, grid/list.
- WebDAV at `/dav/` with HTTP Basic; one login (`ADMIN_USERNAME` / `ADMIN_PASSWORD`) for the web UI, the drive API and WebDAV, with shared per-IP rate limiting.
- Note attachments (toolbar / paste / drag-drop) all go to the one shared `/筆記附件/` folder and are referenced by stable id (`/api/drive/file/<uid>/<name>`), so renames/moves never break notes; referenced files are flagged and protected from accidental deletion; public shares serve only referenced attachments.
- Share a drive file as a direct link `/d/<slug>/<name>` that embeds in Markdown (password and expiry both optional; rename-safe; stop sharing any time).
- Notes with no folder are listed under 「未分類」 (Uncategorized).
- Notes back up into `/筆記備份/` in the drive (keeps 30). Manual by default ("Back up now" in the Backups dialog); automatic daily or weekly backups can be switched on there. External WebDAV/S3 backups remain optional.
- Deploy: create both D1 databases + the `embedding-queue` queue, put the ids in `wrangler.jsonc`, apply both migration sets, set the `ADMIN_USERNAME` and `ADMIN_PASSWORD` secrets (no default username; `admin`, `root` etc. are refused), deploy (see the steps above).

## License
MIT — see [LICENSE](LICENSE). Based on notetion © 2026 transfermer; drive/WebDAV code ported from d1-driver by heartnathan.


## 語意搜尋的嵌入模型 / Embedding model

預設使用 Workers AI `@cf/google/embeddinggemma-300m`（Google，多語言，支援正體中文），不需任何設定。也可用 `EMBEDDING_MODEL` 換成其他 `@cf/...` 嵌入模型。

自訂供應商**預設不啟用**，不綁定任何廠商：只要對方提供標準的 `POST {base}/embeddings` 介面（請求 `{ model, input }`，回應 `{ data: [{ embedding }] }`）即可。須同時設定：

| 變數 | 說明 |
|---|---|
| `EMBEDDING_PROVIDER` | `workers-ai`（預設）或 `custom` |
| `EMBEDDING_BASE_URL` | custom 必填，例如 `https://your-provider.example/v1`（會呼叫 `{base}/embeddings`） |
| `EMBEDDING_MODEL` | custom 必填：供應商的模型 ID；workers-ai 選填 |
| `EMBEDDING_API_KEY` | custom 必填（secret：`npx wrangler secret put EMBEDDING_API_KEY`） |
| `EMBEDDING_DIMENSIONS` | custom 選填，輸出維度（模型支援時） |

缺任何一項就自動回到 Workers AI。非 secret 的變數可在 Cloudflare 後台設定（Workers → inkvault → Settings → Variables），或寫進 `wrangler.jsonc` 的 `vars`。注意：`wrangler deploy` 會以 `wrangler.jsonc` 覆蓋後台的純文字變數。

每個向量會記錄產生它的模型，搜尋只比對目前模型的向量。換模型後請重建索引：

- `GET /api/search/embeddings`：目前的供應商、模型與已索引筆記數
- `POST /api/search/reindex`：補齊缺少或模型不同的向量（有 Queue 時全部排入佇列；否則每次 25 篇，重複呼叫直到 `remaining` 為 0）
