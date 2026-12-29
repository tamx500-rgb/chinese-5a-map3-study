# 學習地圖三：議論文思辨探索站（國語五上第三單元）

本專案採用 **GitHub ＋ Cloudflare Workers ＋ D1 ＋ Static Assets** 全端架構，同源提供學生互動評量網頁與教師排名查詢看板，完全免安裝外部資料庫或手動維護試算表。

## Cloudflare 網頁 3 步驟連接 GitHub 自動部署（免終端機指令）

1. **連接 GitHub 自動部署**
   - 登入 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Import a repository**。
   - 選擇 `tamx500-rgb/chinese-5a-map3-study` → 按 **Deploy**。
   - Cloudflare 會自動依據 `wrangler.jsonc` 部署靜態頁面、API 與自動佈建 D1 資料庫（`chinese-5a-map3-study-db`）。
   - 首次交卷或查詢時，Worker 會自動執行冪等建表（`ensureSchema`），不需手動跑 migration。

2. **設定教師查詢口令（Secret）**
   - 進入剛建立的 Worker → **Settings** → **Variables and Secrets** → **Add**。
   - 類型選 **Secret**，名稱填 `TEACHER_PIN`，值填老師自訂口令（建議 4～8 碼數字，例如 `11503`），按 **Deploy** 套用。

3. **開始使用**
   - **學生端（經 LoiLoNote 推播）**：`https://<你的網址>/`（01～30 像素座號格直接點選、3 秒閱讀緩衝、15 題即時解析回饋）
   - **教師端（僅限老師使用）**：`https://<你的網址>/teacher.html`（預設「教室投影模式」前 5 名；可切換「導師檢視模式」看完整排名、未完成座號、錯題率前三名與異裝置黃旗提醒）

## 本機開發與驗證指令
```bash
# 課文逐字對照檢查
python3 tools/text_check.py --source data/source_clean.txt --json output/data/questions.json

# 本機預覽（需於 .dev.vars 設定 TEACHER_PIN）
wrangler dev --local
```

## 檔案結構
- `wrangler.jsonc`：Cloudflare Worker、Static Assets 與 D1 綁定設定（支援自動佈建）
- `worker/index.js`：後端核分、Append-only 寫入、冪等去重、自動建表與教師口令常數時間驗證
- `worker/migrations/0001_init.sql`：D1 資料表參考定義
- `output/`：學生端（`index.html`）、教師端（`teacher.html`）、題庫與像素素材（`codeart2d` 程式繪製）
- `specs/`：像素角色與圖示的 PixelSpec 規格檔
- `data/source_clean.txt`：經 `學習地圖三.pdf` 核對的基準原文
- `tools/text_check.py`：課文逐字對照檢查工具

## 教學與命名規範
- 對象：國小高年級（11–12 歲），用語簡單明白，採用臺灣繁體中文。
- LoiLoNote 過濾安全：Repo、Worker 名稱、檔名（優先 `index.html`）、`<title>` 與內文皆避開 `game`、`遊戲`、`大冒險` 等詞彙。
- 以 Modern Web Guidance 檢查並相容 iPad Safari 與 Chrome。
