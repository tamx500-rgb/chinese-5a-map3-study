/**
 * 學習地圖三：議論文思辨探索站 — 全站設定檔
 * - 同源部署於 Cloudflare Workers（推薦）時，apiBase 留空即可自動使用 "/api"。
 * - 若前端另外託管於 GitHub Pages，可在此填入 Worker 的 "https://<worker-url>/api"。
 * - 以 file:// 雙擊開啟時，會自動切換為「本機測試模式」（localStorage）。
 */
window.__QUIZ_CONFIG = {
  apiBase: "",
  unitId: "u3-map3-argument",
  maxSeat: 30,
  demoPin: "11503"
};
