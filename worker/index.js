/**
 * 學習地圖三：議論文思辨探索站 — Cloudflare Worker 後端
 *
 * 設計重點：
 * 1. 同源託管靜態網頁（output/）與 API（/api/*），避開 iPad Safari 跨網域問題。
 * 2. D1 SQLite 交易併發安全，UNIQUE(session_id) 確保網路重試不重複記分。
 * 3. Append-only 寫入，避免冒名覆寫其他同學紀錄；僅存兩碼座號（01～30），無個資。
 * 4. 後端依據權威 QUESTION_META 重新核分，不信任前端傳來的分數。
 * 5. 教師口令以 Wrangler Secret（env.TEACHER_PIN）管理，經 SHA-256 + timingSafeEqual 比對；
 *    錯誤達 5 次鎖定 5 分鐘（狀態存於 D1 pin_guard 表，無模組層級可變狀態）。
 */

const UNIT_ID = 'u3-map3-argument';
const MAX_SEAT = 30;
const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCK_MS = 5 * 60 * 1000;
const FAST_THRESHOLD_SEC = 45;

// 權威標準答案表（必須與 output/data/questions.json 100% 一致）
const QUESTION_META = [
  { id: 1, title: '議論文三要素', concept: '議論文三要素', answerIndex: 1 },
  { id: 2, title: '認識論點', concept: '論點定義', answerIndex: 0 },
  { id: 3, title: '認識論證', concept: '論證與論據區辨', answerIndex: 2 },
  { id: 4, title: '第九課論點', concept: '找出文章論點', answerIndex: 3 },
  { id: 5, title: '辨識物例', concept: '論據類型（物例）', answerIndex: 1 },
  { id: 6, title: '三大文體口訣', concept: '三大文體特色', answerIndex: 2 },
  { id: 7, title: '辨識說明文', concept: '文體辨識（說明文）', answerIndex: 0 },
  { id: 8, title: '辨識議論文', concept: '文體辨識（議論文）', answerIndex: 3 },
  { id: 9, title: '比較說明與議論', concept: '客觀陳述與主觀說理', answerIndex: 1 },
  { id: 10, title: '夾心餅乾寫作順序', concept: '夾心餅乾寫作法', answerIndex: 2 },
  { id: 11, title: '辨識言例', concept: '論據類型（言例）', answerIndex: 0 },
  { id: 12, title: '論據寫法四步驟', concept: '論據寫作四步驟', answerIndex: 3 },
  { id: 13, title: '稻穗物例的道理', concept: '論據與論點連結', answerIndex: 1 },
  { id: 14, title: '跨事例歸納論點', concept: '歸納共同論點', answerIndex: 0 },
  { id: 15, title: '辨識結尾破綻', concept: '邏輯一致與重申論點', answerIndex: 2 }
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Teacher-Pin'
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS
    }
  });
}

function padSeat(val) {
  const s = String(val === null || val === undefined ? '' : val).trim().replace(/^'+/, '');
  if (!/^\d{1,2}$/.test(s)) return '';
  const n = Number(s);
  if (n < 1 || n > MAX_SEAT) return '';
  return n < 10 ? '0' + n : String(n);
}

function taipeiTimestamp() {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  const parts = {};
  for (const p of formatter.formatToParts(new Date())) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}:${parts.second}`;
}

async function verifyPinConstantTime(provided, expected) {
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(String(provided || ''))),
    crypto.subtle.digest('SHA-256', encoder.encode(String(expected || '')))
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

/**
 * 冪等自動建表：在 Cloudflare 網頁一鍵連接 GitHub 自動佈建 D1 後，
 * 無須額外執行終端機 migration，首次交卷或查詢即可自動完成初始化。
 */
async function ensureSchema(db) {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS submissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL UNIQUE,
        unit_id TEXT NOT NULL,
        seat_no TEXT NOT NULL,
        score INTEGER NOT NULL,
        correct_count INTEGER NOT NULL,
        total_questions INTEGER NOT NULL,
        first_try_correct INTEGER NOT NULL,
        duration_sec INTEGER NOT NULL,
        device_id TEXT NOT NULL,
        fast_flag INTEGER NOT NULL DEFAULT 0,
        answers_json TEXT NOT NULL,
        submitted_at TEXT NOT NULL
      )`
    ),
    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_submissions_unit_seat
        ON submissions(unit_id, seat_no)`
    ),
    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_submissions_unit_time
        ON submissions(unit_id, submitted_at)`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS pin_guard (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        fail_count INTEGER NOT NULL DEFAULT 0,
        locked_until_ms INTEGER NOT NULL DEFAULT 0
      )`
    ),
    db.prepare(
      `INSERT OR IGNORE INTO pin_guard (id, fail_count, locked_until_ms)
        VALUES (1, 0, 0)`
    )
  ]);
}

function gradeAnswers(rawAnswers) {
  const metaById = new Map();
  for (const m of QUESTION_META) {
    metaById.set(m.id, m);
  }
  const seen = new Set();
  const normalized = [];
  let correctCount = 0;
  let firstTryCorrect = 0;

  for (const item of rawAnswers) {
    if (!item || typeof item !== 'object') continue;
    const qid = Number(item.qid);
    const meta = metaById.get(qid);
    if (!meta || seen.has(qid)) continue;
    seen.add(qid);

    const chosen = Number(item.chosen);
    const isValidChoice = Number.isInteger(chosen) && chosen >= 0 && chosen <= 3;
    const isCorrect = isValidChoice && chosen === meta.answerIndex;
    if (isCorrect) {
      correctCount += 1;
      firstTryCorrect += 1;
    }
    normalized.push({
      qid,
      chosen: isValidChoice ? chosen : -1,
      correct: isCorrect,
      ms: Math.max(0, Math.round(Number(item.ms) || 0))
    });
  }

  normalized.sort((a, b) => a.qid - b.qid);
  const total = QUESTION_META.length;
  const score = Math.round((correctCount / total) * 100);
  return { normalized, correctCount, firstTryCorrect, total, score };
}

async function handleSubmit(request, env) {
  if (!env.DB) {
    return jsonResponse(
      { ok: false, error: '尚未綁定 D1 資料庫（DB），請在 Cloudflare Worker 設定中確認 D1 綁定' },
      500
    );
  }
  await ensureSchema(env.DB);

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: '提交資料格式錯誤' }, 400);
  }

  if (!body || typeof body !== 'object') {
    return jsonResponse({ ok: false, error: '未收到提交資料' }, 400);
  }

  const seatNo = padSeat(body.seatNo);
  if (!seatNo) {
    return jsonResponse({ ok: false, error: '座號必須是 01 到 30 的兩碼數字' }, 400);
  }

  if (!Array.isArray(body.answers) || body.answers.length !== QUESTION_META.length) {
    return jsonResponse({ ok: false, error: '作答題數不完整，請確認全部 15 題皆已作答' }, 400);
  }

  const graded = gradeAnswers(body.answers);
  if (graded.normalized.length !== QUESTION_META.length) {
    return jsonResponse({ ok: false, error: '作答資料重複或缺題' }, 400);
  }

  const durationSec = Math.max(1, Math.round(Number(body.durationSec) || 0));
  const sessionId = String(body.sessionId || crypto.randomUUID()).trim().slice(0, 64);
  const deviceId = String(body.deviceId || 'unknown').trim().slice(0, 64);
  const fastFlag = durationSec < FAST_THRESHOLD_SEC ? 1 : 0;
  const submittedAt = taipeiTimestamp();

  const insertResult = await env.DB.prepare(
    `INSERT OR IGNORE INTO submissions (
      session_id, unit_id, seat_no, score, correct_count, total_questions,
      first_try_correct, duration_sec, device_id, fast_flag, answers_json, submitted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      sessionId,
      UNIT_ID,
      seatNo,
      graded.score,
      graded.correctCount,
      graded.total,
      graded.firstTryCorrect,
      durationSec,
      deviceId,
      fastFlag,
      JSON.stringify(graded.normalized),
      submittedAt
    )
    .run();

  const isDuplicate = !insertResult.meta || Number(insertResult.meta.changes || 0) === 0;
  console.log(
    JSON.stringify({
      event: 'submission',
      unitId: UNIT_ID,
      seatNo,
      score: graded.score,
      durationSec,
      duplicate: isDuplicate
    })
  );

  return jsonResponse({
    ok: true,
    duplicate: isDuplicate,
    unitId: UNIT_ID,
    seatNo,
    score: graded.score,
    correctCount: graded.correctCount,
    total: graded.total,
    firstTryCorrect: graded.firstTryCorrect,
    durationSec,
    submittedAt
  });
}

async function handleLeaderboard(request, env, url) {
  if (!env.DB) {
    return jsonResponse(
      { ok: false, error: '尚未綁定 D1 資料庫（DB），請在 Cloudflare Worker 設定中確認 D1 綁定' },
      500
    );
  }
  await ensureSchema(env.DB);

  const expectedPin = String(env.TEACHER_PIN || '').trim();
  if (!expectedPin) {
    console.error(JSON.stringify({ event: 'config_error', reason: 'TEACHER_PIN missing' }));
    return jsonResponse(
      { ok: false, error: '尚未設定教師口令 Secret（請執行 wrangler secret put TEACHER_PIN）' },
      500
    );
  }

  const nowMs = Date.now();
  const guardRow = await env.DB.prepare(
    'SELECT fail_count, locked_until_ms FROM pin_guard WHERE id = 1'
  ).first();

  const currentFails = guardRow ? Number(guardRow.fail_count || 0) : 0;
  const lockedUntilMs = guardRow ? Number(guardRow.locked_until_ms || 0) : 0;
  if (lockedUntilMs > nowMs) {
    return jsonResponse({ ok: false, error: '口令錯誤次數過多，請 5 分鐘後再試' }, 429);
  }

  const suppliedPin = String(
    request.headers.get('X-Teacher-Pin') || url.searchParams.get('pin') || ''
  ).trim();

  const pinOk = await verifyPinConstantTime(suppliedPin, expectedPin);
  if (!pinOk) {
    const baseFails = lockedUntilMs > 0 ? 0 : currentFails;
    const nextFails = baseFails + 1;
    const nextLock = nextFails >= MAX_PIN_ATTEMPTS ? nowMs + PIN_LOCK_MS : 0;
    await env.DB.prepare(
      'INSERT INTO pin_guard (id, fail_count, locked_until_ms) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET fail_count = excluded.fail_count, locked_until_ms = excluded.locked_until_ms'
    )
      .bind(nextLock > 0 ? 0 : nextFails, nextLock)
      .run();
    console.log(JSON.stringify({ event: 'pin_failed', attempts: nextFails, locked: nextLock > 0 }));
    if (nextLock > 0) {
      return jsonResponse({ ok: false, error: '口令錯誤次數過多，請 5 分鐘後再試' }, 429);
    }
    return jsonResponse({ ok: false, error: '教師口令不正確' }, 401);
  }

  if (currentFails > 0 || lockedUntilMs > 0) {
    await env.DB.prepare(
      'UPDATE pin_guard SET fail_count = 0, locked_until_ms = 0 WHERE id = 1'
    ).run();
  }

  const { results } = await env.DB.prepare(
    `SELECT session_id, seat_no, score, correct_count, total_questions,
            first_try_correct, duration_sec, device_id, fast_flag, answers_json, submitted_at
     FROM submissions
     WHERE unit_id = ?
     ORDER BY submitted_at ASC, id ASC`
  )
    .bind(UNIT_ID)
    .all();

  const records = Array.isArray(results) ? results : [];
  const qStats = new Map();
  for (const meta of QUESTION_META) {
    qStats.set(meta.id, {
      id: meta.id,
      title: meta.title,
      concept: meta.concept,
      total: 0,
      wrong: 0
    });
  }

  const bySeat = new Map();
  for (const rec of records) {
    const seatNo = padSeat(rec.seat_no);
    if (!seatNo) continue;
    const score = Number(rec.score) || 0;
    const firstTry = Number(rec.first_try_correct) || 0;
    const duration = Number(rec.duration_sec) || 0;
    const fast = Number(rec.fast_flag) === 1 || duration < FAST_THRESHOLD_SEC;

    if (!bySeat.has(seatNo)) {
      bySeat.set(seatNo, {
        seatNo,
        firstScore: score,
        bestScore: score,
        bestFirstTry: firstTry,
        bestDuration: duration,
        attempts: 0,
        latestAt: String(rec.submitted_at || ''),
        devices: new Set(),
        fastFlag: false
      });
    }

    const st = bySeat.get(seatNo);
    st.attempts += 1;
    st.latestAt = String(rec.submitted_at || '');
    if (rec.device_id) st.devices.add(String(rec.device_id));
    if (fast) st.fastFlag = true;

    const isBetter =
      score > st.bestScore ||
      (score === st.bestScore && firstTry > st.bestFirstTry) ||
      (score === st.bestScore && firstTry === st.bestFirstTry && duration < st.bestDuration);
    if (isBetter) {
      st.bestScore = score;
      st.bestFirstTry = firstTry;
      st.bestDuration = duration;
    }

    let parsedAnswers = [];
    try {
      parsedAnswers = JSON.parse(String(rec.answers_json || '[]'));
    } catch {
      parsedAnswers = [];
    }
    if (Array.isArray(parsedAnswers)) {
      for (const ans of parsedAnswers) {
        const qs = qStats.get(Number(ans.qid));
        if (qs) {
          qs.total += 1;
          if (!ans.correct) qs.wrong += 1;
        }
      }
    }
  }

  const rankings = [];
  let bestSum = 0;
  let firstSum = 0;
  let goldCount = 0;
  let silverCount = 0;

  for (const st of bySeat.values()) {
    bestSum += st.bestScore;
    firstSum += st.firstScore;
    if (st.bestScore >= 90) goldCount += 1;
    else if (st.bestScore >= 80) silverCount += 1;

    rankings.push({
      seatNo: st.seatNo,
      bestScore: st.bestScore,
      firstScore: st.firstScore,
      bestFirstTry: st.bestFirstTry,
      bestDuration: st.bestDuration,
      attempts: st.attempts,
      latestAt: st.latestAt,
      multiDeviceFlag: st.devices.size > 1,
      fastFlag: st.fastFlag
    });
  }

  rankings.sort((a, b) => {
    if (b.bestScore !== a.bestScore) return b.bestScore - a.bestScore;
    if (b.bestFirstTry !== a.bestFirstTry) return b.bestFirstTry - a.bestFirstTry;
    return a.bestDuration - b.bestDuration;
  });

  for (let i = 0; i < rankings.length; i += 1) {
    if (
      i > 0 &&
      rankings[i].bestScore === rankings[i - 1].bestScore &&
      rankings[i].bestFirstTry === rankings[i - 1].bestFirstTry &&
      rankings[i].bestDuration === rankings[i - 1].bestDuration
    ) {
      rankings[i].rank = rankings[i - 1].rank;
    } else {
      rankings[i].rank = i + 1;
    }
  }

  const missingSeats = [];
  for (let s = 1; s <= MAX_SEAT; s += 1) {
    const code = s < 10 ? '0' + s : String(s);
    if (!bySeat.has(code)) missingSeats.push(code);
  }

  const hardestQuestions = Array.from(qStats.values())
    .filter((qs) => qs.total > 0)
    .map((qs) => ({
      id: qs.id,
      title: qs.title,
      concept: qs.concept,
      total: qs.total,
      wrong: qs.wrong,
      wrongRate: Math.round((qs.wrong / qs.total) * 100)
    }))
    .sort((a, b) => {
      if (b.wrongRate !== a.wrongRate) return b.wrongRate - a.wrongRate;
      return b.wrong - a.wrong;
    })
    .slice(0, 5);

  const participantCount = rankings.length;
  return jsonResponse({
    ok: true,
    unitId: UNIT_ID,
    updatedAt: taipeiTimestamp(),
    maxSeat: MAX_SEAT,
    summary: {
      participants: participantCount,
      totalSubmissions: records.length,
      avgBestScore: participantCount > 0 ? Math.round((bestSum / participantCount) * 10) / 10 : 0,
      avgFirstScore: participantCount > 0 ? Math.round((firstSum / participantCount) * 10) / 10 : 0,
      goldCount,
      silverCount
    },
    missingSeats,
    rankings,
    hardestQuestions
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      try {
        if (pathname === '/api/ping' && request.method === 'GET') {
          return jsonResponse({ ok: true, mode: 'cloudflare', unitId: UNIT_ID, maxSeat: MAX_SEAT });
        }
        if (pathname === '/api/submit' && request.method === 'POST') {
          return await handleSubmit(request, env);
        }
        if (pathname === '/api/leaderboard' && request.method === 'GET') {
          return await handleLeaderboard(request, env, url);
        }
        return jsonResponse({ ok: false, error: '找不到對應的 API 路徑' }, 404);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(JSON.stringify({ event: 'unhandled_error', path: pathname, error: message }));
        return jsonResponse({ ok: false, error: '伺服器發生未預期錯誤' }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
