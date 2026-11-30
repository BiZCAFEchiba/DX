// ============================================================
// Meetup予約URL.js - 知るカフェ マイページから予約URL・空席状況を取得し
//                     Meetup予定シート（I列=予約URL / J列=予約状態）へ連携する
// ============================================================
//
// 照合キー: Meetup予定 F列（予約ID）＝ マイページの meetupId
// 安全策  : 日付・開始時刻がマイページと一致しない行にはURLを付けない（J列「要確認」）
//
// 事前設定: 設定.gs の SHIRU_MYPAGE_BASIC_USER / SHIRU_MYPAGE_BASIC_PASS（マイページのBasic認証）
//
// 初回: Meetup予約URL.gs の setupMeetupUrlTrigger → syncMeetupReserveUrls を実行

const MYPAGE_BASE_URL = 'https://mypage.shirucafe.com';
const MYPAGE_STORE_ID = '38';
const SHEET_MEETUP_URL = 'Meetup予約URL';
const MEETUP_URL_COL = 9;     // I列: 予約URL
const MEETUP_STATUS_COL = 10; // J列: 予約状態
const MEETUP_URL_MAX_PAGES = 40;
const MEETUP_URL_MAX_DETAIL_FETCH = 30;

/**
 * メイン: 15分ごとのトリガーで実行
 */
function syncMeetupReserveUrls() {
  const hour = Number(Utilities.formatDate(new Date(), TIMEZONE, 'H'));
  if (hour < 7 || hour >= 23) {
    Logger.log('syncMeetupReserveUrls: 夜間のためスキップ (' + hour + '時)');
    return;
  }

  const auth = getMypageAuthHeader_();
  if (!auth) {
    Logger.log('❌ 設定.gs の SHIRU_MYPAGE_BASIC_USER / SHIRU_MYPAGE_BASIC_PASS が未設定です');
    return;
  }

  // ① 一覧を全ページ取得
  const listResult = fetchMypageMeetupList_(auth);
  if (listResult.error) {
    Logger.log('❌ 一覧取得失敗: ' + listResult.error + '（前回の結果を維持）');
    notifyMeetupUrlError_(listResult.error);
    return;
  }
  const meetups = listResult.meetups; // id -> info
  Logger.log('マイページ一覧: ' + Object.keys(meetups).length + '件 / ' + listResult.pages + 'ページ');

  // ② Meetup予定シートと照合
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  const sheet = ss.getSheetByName(SHEET_MEETUP);
  if (!sheet || sheet.getLastRow() <= 1) {
    Logger.log('Meetup予定シートが空です');
    writeMeetupUrlSheet_(ss, meetups);
    return;
  }
  sheet.getRange(1, MEETUP_URL_COL, 1, 2).setValues([['予約URL', '予約状態']]);

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const lastRow = sheet.getLastRow();
  const data = sheet.getRange(2, 1, lastRow - 1, MEETUP_STATUS_COL).getValues();

  // 一覧に出てこなかった将来分のIDは詳細ページで個別確認（一覧はページ間で取りこぼすことがある）
  let detailFetched = 0;
  data.forEach(function(row) {
    const id = String(row[5] || '').trim();
    const d = mpToDate_(row[0]);
    if (!id || !d || d < today || meetups[id]) return;
    if (detailFetched >= MEETUP_URL_MAX_DETAIL_FETCH) return;
    detailFetched++;
    const info = fetchMypageMeetupDetail_(id, auth);
    if (info) meetups[id] = info;
  });
  if (detailFetched > 0) Logger.log('詳細ページで個別確認: ' + detailFetched + '件');

  const out = [];
  const touchedDates = {};
  const stats = { linked: 0, full: 0, mismatch: 0, missing: 0 };
  data.forEach(function(row) {
    const prevUrl = String(row[MEETUP_URL_COL - 1] || '');
    const prevStatus = String(row[MEETUP_STATUS_COL - 1] || '');
    const id = String(row[5] || '').trim();
    const d = mpToDate_(row[0]);

    // 過去分・ID無しは前回値を維持
    if (!d || d < today || !id) { out.push([prevUrl, prevStatus]); return; }

    const dateStr = Utilities.formatDate(d, TIMEZONE, 'yyyy-MM-dd');
    touchedDates[dateStr] = true;
    const m = meetups[id];
    if (!m) { stats.missing++; out.push(['', '未掲載']); return; }

    // 安全策: 日付・開始時刻が一致しなければリンクしない
    const rowStart = normalizeHHmm_(String(row[2] || '').split(/[~〜～]/)[0]);
    if (m.date !== dateStr || (rowStart && m.start && rowStart !== m.start)) {
      stats.mismatch++;
      Logger.log('⚠️ 日時不一致 ID=' + id + ' シート=' + dateStr + ' ' + rowStart + ' / マイページ=' + m.date + ' ' + m.start);
      out.push(['', '要確認']);
      return;
    }

    if (m.available) { stats.linked++; out.push([m.url, m.status]); }
    else { stats.full++; out.push(['', m.status]); }
  });
  sheet.getRange(2, MEETUP_URL_COL, out.length, 2).setValues(out);
  Logger.log('連携結果: URL付与=' + stats.linked + ' 満席/終了=' + stats.full + ' 日時不一致=' + stats.mismatch + ' 未掲載=' + stats.missing);

  // ③ 取得結果シートを更新
  writeMeetupUrlSheet_(ss, meetups);

  // ④ 顧客アプリ用キャッシュを破棄（すぐ反映させる）
  const keys = Object.keys(touchedDates).map(function(ds) { return 'meetupsCustomer_' + ds; });
  for (let i = 0; i < keys.length; i += 100) {
    CacheService.getScriptCache().removeAll(keys.slice(i, i + 100));
  }
}

/**
 * トリガー登録（15分ごと）
 */
function setupMeetupUrlTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'syncMeetupReserveUrls') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncMeetupReserveUrls').timeBased().everyMinutes(15).create();
  Logger.log('✅ syncMeetupReserveUrls を15分ごとに登録しました');
}

// ─── マイページ取得 ──────────────────────────────────────────

function getMypageAuthHeader_() {
  // 設定.gs の SHIRU_MYPAGE_BASIC_USER / SHIRU_MYPAGE_BASIC_PASS を使用
  const user = typeof SHIRU_MYPAGE_BASIC_USER !== 'undefined' ? SHIRU_MYPAGE_BASIC_USER : '';
  const pass = typeof SHIRU_MYPAGE_BASIC_PASS !== 'undefined' ? SHIRU_MYPAGE_BASIC_PASS : '';
  if (!user || !pass) return null;
  return 'Basic ' + Utilities.base64Encode(user + ':' + pass);
}

function fetchMypageHtml_(url, auth) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = UrlFetchApp.fetch(url, {
        headers: { 'Authorization': auth },
        followRedirects: true,
        muteHttpExceptions: true
      });
      const code = res.getResponseCode();
      if (code === 200) return { html: res.getContentText() };
      if (code === 401) return { error: 'Basic認証エラー(401)。ID/パスワードを確認してください' };
      if (attempt === 1) return { error: 'HTTP ' + code + ' ' + url };
    } catch (e) {
      if (attempt === 1) return { error: e.message };
    }
    Utilities.sleep(1500);
  }
  return { error: 'unknown' };
}

/**
 * 一覧を全ページ取得して { id: info } を返す
 */
function fetchMypageMeetupList_(auth) {
  const meetups = {};
  let lastPage = 1;
  let page = 1;
  for (; page <= Math.min(lastPage, MEETUP_URL_MAX_PAGES); page++) {
    const url = MYPAGE_BASE_URL + '/user/meetups?store_id=' + MYPAGE_STORE_ID + '&month=-1&lang=ja&page=' + page;
    const r = fetchMypageHtml_(url, auth);
    if (r.error) return { error: r.error };
    const html = r.html;

    if (page === 1) {
      const pageNums = (html.match(/[?&;]page=(\d+)/g) || []).map(function(s) { return Number(s.replace(/\D/g, '')); });
      lastPage = Math.max.apply(null, [1].concat(pageNums));
    }

    const cards = parseMypageListCards_(html);
    if (page === 1 && cards.length === 0) {
      return { error: '一覧からMeetupを読み取れませんでした（ページ構造が変わった可能性）' };
    }
    cards.forEach(function(c) { if (!meetups[c.id]) meetups[c.id] = c; });
    Utilities.sleep(500);
  }
  return { meetups: meetups, pages: page - 1 };
}

/**
 * 一覧HTMLのカードを解析
 */
function parseMypageListCards_(html) {
  const parts = html.split('class="thumbnail-meetup"').slice(1);
  const cards = [];
  parts.forEach(function(c) {
    const idm = c.match(/meetups\/detail\/(\d+)\?page=(\d+)/) || c.match(/meetups\/detail\/(\d+)/);
    const dm = c.match(/glyphicon-calendar"><\/span>\s*(\d{4})\/(\d{1,2})\/(\d{1,2})/);
    const tm = c.match(/glyphicon-time"><\/span>\s*(\d{1,2}:\d{2})\s*~\s*(\d{1,2}:\d{2})/);
    const sm = c.match(/残り(\d+)席\s*\/\s*全(\d+)席/);
    if (!idm || !dm || !sm) return;
    const stm = c.match(/reserve-seat">([^<]*)</);
    cards.push(buildMeetupInfo_(
      idm[1], idm[2] || '1',
      dm[1] + '-' + mpPad2_(dm[2]) + '-' + mpPad2_(dm[3]),
      tm ? normalizeHHmm_(tm[1]) : '', tm ? normalizeHHmm_(tm[2]) : '',
      Number(sm[1]), Number(sm[2]),
      stm ? stm[1].trim() : ''
    ));
  });
  return cards;
}

/**
 * 詳細ページから1件取得（一覧で見つからなかった場合）
 */
function fetchMypageMeetupDetail_(id, auth) {
  const r = fetchMypageHtml_(MYPAGE_BASE_URL + '/user/meetups/detail/' + id + '?lang=ja', auth);
  Utilities.sleep(300);
  if (r.error) { Logger.log('詳細取得失敗 ID=' + id + ': ' + r.error); return null; }
  const html = r.html;
  const dm = html.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
  const tm = html.match(/(\d{1,2}:\d{2})\s*~\s*(\d{1,2}:\d{2})/);
  const sm = html.match(/残り(\d+)席\s*\/\s*全(\d+)席/);
  if (!dm || !sm) return null;
  const stm = html.match(/reserve-seat">([^<]*)</);
  return buildMeetupInfo_(
    id, '1',
    dm[1] + '-' + mpPad2_(dm[2]) + '-' + mpPad2_(dm[3]),
    tm ? normalizeHHmm_(tm[1]) : '', tm ? normalizeHHmm_(tm[2]) : '',
    Number(sm[1]), Number(sm[2]),
    stm ? stm[1].trim() : ''
  );
}

function buildMeetupInfo_(id, page, date, start, end, remaining, capacity, rawStatus) {
  let status;
  if (/終了/.test(rawStatus)) status = '終了';
  else if (/満席/.test(rawStatus) || remaining <= 0) status = '満席';
  else if (/わずか/.test(rawStatus)) status = 'わずか';
  else status = '受付中';
  const available = status === '受付中' || status === 'わずか';
  return {
    id: id, page: page, date: date, start: start, end: end,
    remaining: remaining, capacity: capacity, status: status, available: available,
    url: MYPAGE_BASE_URL + '/user/meetups/detail/' + id + '?page=' + page + '&lang=ja'
  };
}

// ─── シート出力・通知 ──────────────────────────────────────────

function writeMeetupUrlSheet_(ss, meetups) {
  let sh = ss.getSheetByName(SHEET_MEETUP_URL);
  if (!sh) sh = ss.insertSheet(SHEET_MEETUP_URL);
  const now = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm');
  const rows = Object.keys(meetups).map(function(id) { return meetups[id]; })
    .sort(function(a, b) { return (a.date + a.start + a.id).localeCompare(b.date + b.start + b.id); })
    .map(function(m) {
      return [m.id, m.date, m.start, m.end, m.remaining + '/' + m.capacity, m.status, m.available ? m.url : '', now];
    });
  sh.clearContents();
  sh.getRange(1, 1, 1, 8).setValues([['meetupId', '開催日', '開始', '終了', '残席/定員', '状態', '予約URL', '最終確認']]);
  if (rows.length > 0) {
    sh.getRange(2, 1, rows.length, 8).setNumberFormat('@').setValues(rows);
  }
}

/**
 * 連続失敗時のみ通知（1時間に1回まで）
 */
function notifyMeetupUrlError_(message) {
  const cache = CacheService.getScriptCache();
  if (cache.get('meetupUrlErrorNotified')) return;
  cache.put('meetupUrlErrorNotified', '1', 3600);
  try {
    sendLineWorksGroupMessage('⚠️【Meetup予約URL連携エラー】\n' + message + '\n顧客アプリの予約ボタンは前回の状態のまま表示されます。');
  } catch (e) {
    Logger.log('エラー通知失敗: ' + e.message);
  }
}

// ─── ユーティリティ ──────────────────────────────────────────

function mpToDate_(v) {
  if (!v) return null;
  const d = v instanceof Date ? new Date(v.getTime()) : new Date(v);
  if (isNaN(d.getTime())) return null;
  return d;
}

function mpPad2_(n) { return ('0' + String(n)).slice(-2); }

function normalizeHHmm_(s) {
  const m = String(s || '').match(/(\d{1,2}):(\d{2})/);
  return m ? mpPad2_(m[1]) + ':' + m[2] : '';
}
