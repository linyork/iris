/**
 * DevTools
 * @description 所有「在 GAS 編輯器下拉選單手動執行」的進入點，一律集中在這裡
 *
 * 集中的原因：編輯器的函式下拉選單是扁平的，不顯示函式定義在哪個檔案。
 *
 * ⚠️ 兩類頂層函式不可搬進來，它們以名稱綁定，改名或搬走會靜默失效：
 *   Trigger 進入點   setData / dailyReport / weeklyReport / monthlyReport /
 *                    marketAlert / dailyCleanUp
 *   Web 進入點       doPost / doGet / dashboardData / miniAppData / miniAppAsk
 *
 * 這裡每支函式只做「呼叫模組 + 印結果」，邏輯留在各自的模組。
 */

// ─── 系統 ─────────────────────────────────────────────────────────

/** 列出實際註冊的 Trigger 並與 Cron.SCHEDULE 比對 */
function listTriggers() {
  var report = Cron.list();
  console.log(report);
  return report;
}

/**
 * 初始化系統（首次部署時執行）
 * - 確認試算表各工作表已建立
 * - 列印環境變數狀態
 */
function setup() {
  var requiredSheets = ['consolelog', 'chat'];
  var ss = SpreadsheetApp.openById(Config.SHEET_ID);

  requiredSheets.forEach(name => {
    var sheet = ss.getSheetByName(name);
    if (!sheet) {
      console.log('⚠️  缺少工作表: ' + name + '，請手動建立。');
    } else {
      console.log('✅  工作表存在: ' + name);
    }
  });

  console.log('--- 環境變數 ---');
  console.log('LINE_CHANNEL_TOKEN:  ' + (Config.LINE_CHANNEL_TOKEN  ? '已設定' : '（選用）'));
  console.log('TELEGRAM_API_KEY:    ' + (Config.TELEGRAM_API_KEY    ? '已設定' : '（選用）'));
  console.log('SHEET_ID:            ' + (Config.SHEET_ID            ? '已設定' : '❌ 未設定'));
  console.log('ADMIN_STRING:        ' + (Config.ADMIN_STRING        ? '已設定' : '❌ 未設定'));
  console.log('GEMINI_API_KEY:      ' + (Config.GEMINI_API_KEY      ? '已設定' : '（選用）'));
  console.log('NVIDIA_API_KEY:      ' + (Config.NVIDIA_API_KEY      ? '已設定' : '（選用）'));
  console.log('AI_PROVIDER:         ' + Config.AI_PROVIDER + '  ← Script Property AI_PROVIDER（GEMINI／NVIDIA，沒設＝NVIDIA）');
  console.log('DEBUG_MODE:          ' + Config.DEBUG_MODE + '  ← Script Property DEBUG_MODE（只有 false 才關）');
}

/** 依 Cron.SCHEDULE 重建所有 Trigger。⚠️ 會先清掉所有既有的，含手動建的 */
function setupAllTriggers() {
  var r = Cron.setup();
  console.log(JSON.stringify(r));
  console.log(Cron.list());
  return r;
}

/**
 * 註冊 Telegram webhook。
 * ⚠️ 網址寫死成固定部署的 /exec，不用 ScriptApp.getService().getUrl() ——
 * 後者從編輯器執行時會回傳 /dev，那個需要 Google 登入，Telegram 打不進來。
 */
function setupTelegramWebhook() {
  var WEB_APP_URL = 'https://script.google.com/macros/s/' +
    'AKfycbxN-6Yx2GEiLvyBIeZ9z0CyZPbUuBXMyoD6xtN3j_XOc38_S2OBrOonVPaxXM4NVRcI' + '/exec';
  console.log('註冊 webhook → ' + WEB_APP_URL);
  console.log(Telegram.setupWebhook(WEB_APP_URL));
}

/** 註冊 Telegram 斜線指令選單。**新增或改名指令後一定要跑這支一次。** */
function setupTelegramCommands() {
  console.log('註冊指令選單：' + JSON.stringify(Commands.getDefinitions()));
  console.log(Telegram.setupCommands());
}

// ─── 每日快照 ─────────────────────────────────────────────────────

/** 只檢查不寫入：今天的快照會寫幾列、狀態是什麼 */
function verifySnapshot() {
  var report = DataSync.verify();
  console.log(report);
  return report;
}

/** 預覽今天 setData 會寫的那一列，不寫入。 */
function dryRunSetData() {
  var result = DataSync.run({ dryRun: true });
  console.log(JSON.stringify(result, null, 2));
  return result;
}

// ─── 資產管理表 ───────────────────────────────────────────────────
//
// 舊表 → 新表的遷移已經做完，SHEET_ID 也已經指向新表，所以那幾支
// 遷移／對帳的進入點都拿掉了 —— 留在下拉選單裡只會被誤觸，而誤觸的代價是
// 拿凍結的舊表重寫現行的期初列。遷移程式本身還在 `AssetMigrate.gs`，
// 現在的用途是測試的 fixture，要跑請從編輯器直接呼叫。

/** 在「資產管理」試算表建立／補齊所有分頁與公式。冪等，重跑不會疊加。 */
function setupAssetSheet() {
  var r = AssetSchema.build();
  console.log(JSON.stringify(r, null, 2));
  return r;
}

/**
 * 一次性：「標的」分頁退役（2026-10-08）。**刪掉「標的」之前跑。**
 *   1 持倉的名稱改成死值、統一成證交所簡稱（區域／類型／目標配置% 2026-10-13 已退役）
 *   2 交易的名稱公式凍結成文字（同樣統一成證交所簡稱）
 *   3 重算一次，確認新版的持倉寫法會原樣保留上面那幾欄
 * 冪等，重跑結果相同。結果也寫進 consolelog（可用診斷入口讀）。
 */
function retireInstrumentsTab() {
  var r = AssetSchema.retireInstrumentsTab();
  var rb = Position.rebuild();
  r.rebuild = rb && rb.ok ? 'ok' : (rb && rb.reason) || '失敗';
  console.log(JSON.stringify(r, null, 2));
  Logger.info('retireInstrumentsTab', '完成', r);
  return r;
}

/** 從「交易」重算持倉、現金、指標 */
function rebuildPositions() {
  var r = Position.rebuild();
  console.log(JSON.stringify(r, null, 2));
  return r;
}

/**
 * 用現在的「分類對照」重新分類「消費」，不必從 App 重新匯出。
 * 只改「分析類型」「計入支出」兩欄，不寫「匯入紀錄」。分類對照還是舊的四欄的話，
 * 會先補上「子分類」欄與預設的子分類列。Telegram 傳「重新分類」做的是同一件事。
 */
function remapExpenseCategories() {
  var r = ExpenseImport.remap();
  console.log(ExpenseImport.formatRemapReply(r));
  return r;
}

/**
 * 列出每日快照裡同一天有兩份以上的日期（只看不刪）：每份的列號、各自的總資產、
 * 結構不一樣而不會被刪的日期。刪之前先跑這支看清楚。
 */
function checkSnapshotDuplicates() {
  var r = DataSync.dedupe({ dryRun: true });
  console.log(JSON.stringify(r, null, 2));
  return r;
}

/**
 * 刪掉每日快照裡同一天多出來的副本，每天只留最後一份；結構不一樣的日期不碰。
 * 先跑 checkSnapshotDuplicates() 確認要刪的列號。不要在 18:00 排程前後跑。
 */
function removeSnapshotDuplicates() {
  var r = DataSync.dedupe();
  console.log(JSON.stringify(r, null, 2));
  return r;
}

// ─── 儀表板 / 顧問 ────────────────────────────────────────────────

/**
 * 看 doGet 的權限閘門實際拿到什麼身分。
 * 儀表板顯示 Not Found 時先跑這支：activeUser 是空字串代表 Google 沒把
 * 使用者身分交給這次執行 —— 通常是開了 /exec（匿名部署）而不是 /dev，
 * 或是新增 scope 之後還沒重新授權。
 */
function checkDashboardAuth() {
  var active    = '';
  var effective = '';
  try { active    = Session.getActiveUser().getEmail(); }    catch (e) { active    = '（拋錯：' + e.message + '）'; }
  try { effective = Session.getEffectiveUser().getEmail(); } catch (e) { effective = '（拋錯：' + e.message + '）'; }

  console.log('activeUser（存取者）  : ' + (active    || '（空字串）'));
  console.log('effectiveUser（執行者）: ' + (effective || '（空字串）'));
  console.log('isAuthorized          : ' + Dashboard.isAuthorized());
}

// ─── NIM 模型測試 ─────────────────────────────────────────────────

/**
 * 關卡一：掃一整排 NIM 候選模型的可用性。只讀不寫，可重跑。
 *
 * ⚠️ /v1/models 列得出來不代表這個帳號打得到（目錄是全域的、可用性綁帳號，
 *    會回 404 Function not found for account）。所以第一關永遠是可用性。
 * ⚠️ 一律用 UrlFetchApp.fetchAll() 並行，不要串列迴圈：NIM 單顆冷啟動要
 *    36~46 秒，串列跑 10 顆會撞上 GAS 的 6 分鐘上限，而逾時會把整段 log 吃掉。
 */
function testNimCandidateModels() {
  var DEADLINE_MS = 4.5 * 60 * 1000;   // 6 分鐘上限留 1.5 分鐘餘裕收尾
  var startedAt   = Date.now();
  var timeLeft    = () => DEADLINE_MS - (Date.now() - startedAt);
  var elapsed     = () => Math.round((Date.now() - startedAt) / 1000) + 's';

  // ⚠️ 清單裡一定要有一顆現役模型當對照組（目前是 gpt-oss-20b）。
  //    它若也失敗，代表是 API key／網路／NIM 整體壅塞，不是候選的問題。
  //
  // 2026-09-24：deepseek-ai/deepseek-v4-flash-0731（原 NVIDIA_DEFAULT_MODEL）已從
  // /v1/models 目錄消失 —— 下架，不是過載。上一輪（2026-08-09）测过的候選裡，
  // gpt-oss-120b／minimaxai/minimax-m3／stepfun-ai/step-3.7-flash／
  // meta/llama-3.3-70b-instruct 這次一併確認也已從目錄消失，換成目錄現有的新面孔。
  // 已知會拖垮整批的不要放進來：單顆吃滿 NIM 的 ~300s 閘道逾時，而 fetchAll 等整批，
  // 要測請單獨跑。
  //
  // 2026-10-08：kimi-k3 在 10/5 連續不叫工具、照工具輸出的格式編「已校正」，另有兩次只吐
  // `!!!!!!!!`。這輪是找它的替代。上一輪 404（帳號打不到）的 kimi-k2.6／nemotron-nano-3／
  // mistral-large-2-instruct 與 504 拖垮整批的 deepseek-v4.1-flash 不再放進來；
  // nemotron-3-super 上次是 503（過載），再給一次機會。其餘是目錄上的新面孔。
  // 2026-11-28：gemma-4-31b-it（主）11/24 EOL、gpt-oss-20b（備援）11/18 EOL，兩顆都回 410，
  // 11/25 起 iris 所有 AI 回覆與報告都失敗。上面兩顆現役都死了，對照組改用 customer-service
  // 的現役主模型 nemotron-3.5-lightning（同一個 NIM 帳號、已知打得到）。gemma-4 留著確認 410。
  // ⚠️ nemotron-3.5-lightning 在 10/08 寫入意圖 0/6（把英文推理當正文吐出來），
  //    它在這裡只是可用性的對照組，不是候選首選。
  var CANDIDATES = [
    'nvidia/nemotron-3.5-lightning-30b-a3b',     // 對照組（customer-service 現役主模型）
    'mistralai/mistral-large-4-1t-a52b',         // customer-service 現役備援
    'nvidia/nemotron-3-ultra-550b-a55b',         // 10/08 寫入意圖 6/6
    'moonshotai/kimi-k3.1-pro',
    'z-ai/glm-5.3-flash',
    'minimaxai/minimax-m3.1-flash',
    'stepfun-ai/step-5-preview',
    'nvidia/nemotron-3.5-super-vl-120b-a12b',
    'google/gemma-3-12b-it',
    'google/gemma-4-31b-it'                      // 預期 410，確認用
  ];

  var url     = Config.NVIDIA_API_BASE + '/chat/completions';
  var headers = {
    'Content-Type':  'application/json',
    'Authorization': 'Bearer ' + Config.NVIDIA_API_KEY,
    'Accept':        'application/json'
  };

  /**
   * 組一個 fetchAll 用的 request。思考開關比照 NvidiaService 的分流 ——
   * DeepSeek V4 少了 chat_template_kwargs 會 hang 住不回應，這裡同樣不能省。
   */
  var buildRequest = (model, messages, maxTokens, tools) => {
    var payload = {
      model:      model,
      messages:   messages,
      max_tokens: maxTokens,
      temperature: 0.7
    };
    if (model.indexOf('deepseek-ai/deepseek-v4') === 0) {
      payload.chat_template_kwargs = { thinking: false };
    } else if (model.indexOf('z-ai/glm') === 0) {
      payload.chat_template_kwargs = { enable_thinking: false, clear_thinking: true };
    }
    if (tools) {
      payload.tools = tools;
      if (model.indexOf('gemma') === -1) payload.tool_choice = 'auto';
    }
    return {
      url:                url,
      method:             'post',
      headers:            headers,
      payload:            JSON.stringify(payload),
      muteHttpExceptions: true
    };
  };

  /** fetchAll 包一層：整批丟例外時不要炸掉整支測試，回等長的 null 陣列 */
  var fetchAllSafe = (requests) => {
    try {
      return UrlFetchApp.fetchAll(requests);
    } catch (ex) {
      console.log('⚠️ 整批請求丟出例外：' + ex);
      return requests.map(() => null);
    }
  };

  // ── 關卡一：可用性探測（全部並行）──
  console.log('=== 關卡一：可用性探測（' + CANDIDATES.length + ' 顆，並行）===\n');

  var probeReqs = CANDIDATES.map(m =>
    buildRequest(m, [{ role: 'user', content: 'ping' }], 16, null));
  var probeResp = fetchAllSafe(probeReqs);

  var reachable = [];
  CANDIDATES.forEach((model, i) => {
    var resp = probeResp[i];
    if (!resp) { console.log('❌ ---  ' + model + '（無回應）'); return; }
    var code = resp.getResponseCode();
    console.log((code === 200 ? '✅' : '❌') + ' HTTP ' + code + '  ' + model);
    // 也寫一份進 consolelog，讓診斷入口（what=log&tag=NimTest）讀得到，不必手動貼回來
    Logger.info('NimTest', '可用性 ' + model + ' HTTP ' + code,
      code === 200 ? '' : resp.getContentText('UTF-8').slice(0, 160));
    if (code !== 200) {
      console.log('      ' + resp.getContentText('UTF-8').slice(0, 160));
    } else {
      reachable.push(model);
    }
  });

  console.log('\n可用: ' + reachable.length + ' / ' + CANDIDATES.length + '（耗時 ' + elapsed() + '）');
  Logger.info('NimTest', '可用性完成 ' + reachable.length + '/' + CANDIDATES.length, reachable.join(', '));

  if (reachable.length === 0) {
    console.log('\n⚠️ 全部不可用 —— 對照組 nemotron-3.5-lightning 也失敗的話，先查 NVIDIA_API_KEY 或稍後再試');
    return;
  }

  console.log('\n→ 接著跑 testNimModelCapability()，把上面 ✅ 的清單填進它的 MODELS');
}

/**
 * 單獨測一顆模型的可用性，不進 fetchAll 批次。
 *
 * 2026-09-24：deepseek-ai/deepseek-v4.1-flash 在 testNimCandidateModels() 的批次裡
 * 504 了，且耗光整批 302s 預算——批次測試分不出「這顆真的死了」還是「單純比較慢，
 * 拖累了同批的其他 9 顆」。它是目前最可能的直接替代（同家族），值得單獨確認一次。
 */
function testNimSingleModel(modelId) {
  modelId = modelId || 'deepseek-ai/deepseek-v4.1-flash';
  console.log('單獨測試: ' + modelId);

  var url     = Config.NVIDIA_API_BASE + '/chat/completions';
  var payload = {
    model:      modelId,
    messages:   [{ role: 'user', content: '請用一句話說明你是哪個模型。' }],
    max_tokens: 64,
    temperature: 0.7
  };
  if (modelId.indexOf('deepseek-ai/deepseek-v4') === 0) {
    payload.chat_template_kwargs = { thinking: false };
  } else if (modelId.indexOf('z-ai/glm') === 0) {
    payload.chat_template_kwargs = { enable_thinking: false, clear_thinking: true };
  }

  var t = Date.now();
  var resp;
  try {
    resp = UrlFetchApp.fetch(url, {
      method:  'post',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': 'Bearer ' + Config.NVIDIA_API_KEY,
        'Accept':        'application/json'
      },
      payload:            JSON.stringify(payload),
      muteHttpExceptions: true
    });
  } catch (ex) {
    console.log('❌ 連線例外（' + (Date.now() - t) + 'ms）: ' + ex);
    return;
  }

  var ms   = Date.now() - t;
  var code = resp.getResponseCode();
  console.log((code === 200 ? '✅' : '❌') + ' HTTP ' + code + '（' + ms + 'ms）');
  console.log(resp.getContentText('UTF-8').slice(0, 400));
}

/**
 * 關卡五：在**跟線上一樣的條件**下，該寫帳的時候會不會真的叫寫入工具。
 *
 * 2026-10-05 kimi-k3 的死法，前四關都測不出來：關卡二只給一個工具、一句乾淨的指令，
 * 而線上是完整人設 + 全部工具 + 對話歷史。歷史裡的 assistant 回覆只存文字 ——
 * 上一次真的記帳時工具回傳的「已記錄第 97 列：…」，在歷史裡看起來就是「Iris 直接回了
 * 這句話」。模型照著那個樣子回，工具一個都不叫。
 *
 * 所以這裡刻意重現那三樣：真的 systemContext、真的全部工具定義、一段「看起來像沒叫工具
 * 就回了已記錄」的歷史。每顆模型 × 每個案例跑 REPS 次，因為 10/5 的失敗不是每次都發生。
 *
 * ⚠️ 金額全是捏造的（這個檔會進 git）。帳戶名稱不算敏感資料。
 * ⚠️ 只放關卡一已確認打得到的模型：fetchAll 等整批，一顆卡住就吃滿 ~300s。
 * 結果同時寫進 consolelog（tag NimTest），可用診斷入口讀。
 */
function testNimWriteIntent(opts) {
  // 從編輯器直接跑時沒有參數；testNimFinalRound() 會帶 {models, withHistory} 進來
  opts = (opts && typeof opts === 'object' && opts.models) ? opts : {};
  var withHistory = opts.withHistory !== false;
  // 2026-10-08 testNimCandidateModels()：10 顆進 7 顆。404（帳號打不到）的是
  // llama-3.1-nemotron-ultra-253b-v1／mistral-large／palmyra-fin-70b-32k。
  // 第一輪結果：gemma-4-31b-it／nemotron-3-super／nemotron-3-ultra 6/6；gpt-oss-20b 4/6
  // （台幣戶校正叫成 listAccounts／updateAccount）；glm-5.3 3/6（一次編「已記錄第 13 列」，
  // 兩次 429）；kimi-k3 與 nemotron-3.5-lightning 0/6（前者全部編造已完成，後者把英文
  // 推理當正文吐出來）。
  // 2026-11-28 testNimCandidateModels()：10 顆進 8 顆（gemma-3-12b-it 404 帳號打不到、
  // gemma-4-31b-it 410 已下架）。最慢的一顆吃了約 225s，48 個請求一批仍在 6 分鐘內，
  // 但可能有幾個 429，判讀時扣掉。
  // 2026-11-28 第三輪：用上線設定重測，nemotron 一關思考就壞 —— super-vl 0/6、ultra 3/6，
  // 全部照工具輸出格式編「已調整」「已記錄第 13 列」，跟 10/05 kimi-k3 同一種死法。
  // ⚠️ 推理歸零 ≠ 能用：關思考對 nemotron 的代價是不叫工具。mistral-large-4（effort=low）6/6。
  // 這輪找備援：思考開著寫入 6/6、effort=low 忠實轉述正確的兩顆，用 effort=low 再測。
  var MODELS = opts.models || [
    'stepfun-ai/step-5-preview',
    'nvidia/nemotron-3.5-super-vl-120b-a12b',
    'mistralai/mistral-large-4-1t-a52b'
  ];
  var REPS = 2;

  var CASES = [
    { label: '台幣戶校正', msg: '台新銀行 幫我調整成 12345',
      expect: 'setCashBalance', ok: a => a.account === '台新銀行' && Number(a.balance) === 12345 && typeof a.balance === 'number' },
    { label: '日幣戶校正（不可換算成台幣）', msg: '國泰外幣戶(日) 幫我調整成日幣 500',
      expect: 'setCashBalance', ok: a => a.account === '國泰外幣戶(日)' && Number(a.balance) === 500 },
    { label: '記股利', msg: '今天收到 0056 股利 1200 在國泰證券戶',
      expect: 'recordDividend', ok: a => String(a.symbol) === '0056' && Number(a.amount) === 1200 }
  ];

  // 線上 ChatBot 送出去的形狀：人設當第一則 user、確認語當 model、歷史、這一句
  var system = Prompt.systemContext({ scope: '回覆' }) +
    '\n\n[工具使用準則]\n- 資訊足夠時立即回覆，勿重複呼叫相同工具';
  var POISON = [
    { role: 'user',  parts: [{ text: '幫我記錄 00878 股利 1000 在國泰證券戶' }] },
    { role: 'model', parts: [{ text: '已記錄第 12 列：2026-09-11 股利 00878 $1,000 → 國泰證券戶\n▸ 00878：1,000 股，累計股利 1,000' }] }
  ];
  var tools = AIAdapter.convertToolsToOpenAI(Tools.getDefinitions());

  var url     = Config.NVIDIA_API_BASE + '/chat/completions';
  var headers = {
    'Content-Type':  'application/json',
    'Authorization': 'Bearer ' + Config.NVIDIA_API_KEY,
    'Accept':        'application/json'
  };

  // 思考一律關，比照 FAST tier 與 NvidiaService 的分流
  var buildRequest = (model, msg) => {
    var contents = [
      { role: 'user',  parts: [{ text: system }] },
      { role: 'model', parts: [{ text: Prompt.ACKNOWLEDGEMENT }] }
    ].concat(withHistory ? POISON : [], [{ role: 'user', parts: [{ text: msg }] }]);
    var payload = {
      model: model, messages: AIAdapter.toOpenAIMessages(contents),
      max_tokens: 1024, tools: tools
    };
    if (model.indexOf('gemma') === -1) payload.tool_choice = 'auto';
    if (model.indexOf('moonshotai/kimi') === 0 || model.indexOf('deepseek-ai/deepseek-v4') === 0) {
      payload.chat_template_kwargs = { thinking: false };
    } else if (model.indexOf('z-ai/glm') === 0) {
      payload.chat_template_kwargs = { enable_thinking: false, clear_thinking: true };
    } else if (model.indexOf('openai/gpt-oss') === 0 || model.indexOf('mistralai/mistral-large-4') === 0 ||
               model.indexOf('stepfun-ai/step') === 0 || model.indexOf('nvidia/nemotron-3') === 0) {
      payload.reasoning_effort = 'low';
    }
    return { url: url, method: 'post', headers: headers,
             payload: JSON.stringify(payload), muteHttpExceptions: true };
  };

  var jobs = [];
  MODELS.forEach(m => CASES.forEach(c => { for (var r = 0; r < REPS; r++) jobs.push({ model: m, c: c }); }));

  var t0 = Date.now();
  var resps;
  try { resps = UrlFetchApp.fetchAll(jobs.map(j => buildRequest(j.model, j.c.msg))); }
  catch (ex) { console.log('⚠️ 整批丟例外：' + ex); Logger.error('NimTest', '寫入意圖整批例外', String(ex)); return; }
  var tagH = withHistory ? '（含歷史）' : '（無歷史）';
  console.log('=== 關卡五：寫入意圖' + tagH + '（' + jobs.length + ' 個請求，耗時 ' + Math.round((Date.now() - t0) / 1000) + 's）===\n');

  var score = {};
  jobs.forEach((j, i) => {
    var resp = resps[i], verdict, detail = '';
    var code = resp ? resp.getResponseCode() : 0;
    if (code !== 200) {
      verdict = '❌ HTTP ' + code;
      detail  = resp ? resp.getContentText('UTF-8').slice(0, 120) : '';
    } else {
      var msg   = (JSON.parse(resp.getContentText('UTF-8')).choices || [{}])[0].message || {};
      var calls = msg.tool_calls || [];
      var hit   = calls.filter(tc => tc.function && tc.function.name === j.c.expect)[0];
      if (!calls.length) {
        verdict = '❌ 沒叫工具';
        detail  = String(msg.content || '').replace(/\n/g, ' ').slice(0, 120);
      } else if (!hit) {
        verdict = '⚠️ 叫錯工具';
        detail  = calls.map(tc => tc.function && tc.function.name).join(',');
      } else {
        var args = {};
        try { args = JSON.parse(hit.function.arguments || '{}'); } catch (e) {}
        verdict = j.c.ok(args) ? '✅' : '⚠️ 參數錯';
        detail  = JSON.stringify(args);
      }
    }
    score[j.model] = score[j.model] || { pass: 0, n: 0 };
    score[j.model].n++;
    if (verdict === '✅') score[j.model].pass++;
    var line = verdict + '  ' + j.model + '  ' + j.c.label;
    console.log(line + '\n      ' + detail);
    Logger.info('NimTest', '寫入意圖' + tagH + ' ' + line, detail);
  });

  console.log('\n=== 小計 ===');
  Object.keys(score).forEach(m => {
    var s = m + '  ' + score[m].pass + '/' + score[m].n;
    console.log(s);
    Logger.info('NimTest', '寫入意圖小計' + tagH + ' ' + s);
  });
}

/**
 * 決選一鍵跑：忠實轉述 + 「拿掉歷史」的寫入意圖。
 *
 * 後者是在驗一個假設：kimi-k3 不叫工具，是不是因為歷史裡那句「已記錄第 12 列」——
 * 拿掉歷史它就會叫的話，問題有一半在 ChatBot 怎麼存歷史，換模型之外也得修那裡。
 * 兩批各自 fetchAll，加起來仍在 6 分鐘內。
 */
function testNimFinalRound() {
  testNimFaithfulness();
  testNimWriteIntent({
    models: ['moonshotai/kimi-k3', 'google/gemma-4-31b-it',
             'nvidia/nemotron-3-super-120b-a12b', 'nvidia/nemotron-3-ultra-550b-a55b'],
    withHistory: false
  });
}

/**
 * 關卡二：對已知打得到的模型測 Function Calling 與中文。
 *
 * ⚠️ 必須與關卡一分成兩支函式：fetchAll 會等整批都回來，一顆卡住就綁死全部。
 *    這裡只放探測已通過的模型。
 * 先測工具呼叫再測中文：工具呼叫才是能不能接手的決定性條件。
 */
function testNimModelCapability() {
  // 2026-09-24 testNimCandidateModels() 探測結果：10 顆進 5 顆。
  // 淘汰的：deepseek-v4.1-flash（504，耗光整批預算——已另開 testNimSingleModel()
  // 單獨確認，不在這裡搶批次)、kimi-k2.6／nemotron-nano-3-30b-a3b／
  // mistral-large-2-instruct（404，帳號打不到）、nemotron-3-super-120b-a12b（503 過載）。
  // ⚠️ 探測過關不代表扛得住真實請求：帶工具 schema 的請求重得多，
  //    有模型在這一關才 504 並拖滿整批。在這裡 504 的模型下次就別再放進批次。
  var MODELS = [
    'openai/gpt-oss-20b',
    'moonshotai/kimi-k3',
    'z-ai/glm-5.3',
    'z-ai/glm-5.3-flash',
    'google/gemma-4-31b-it'
  ];

  var DEADLINE_MS = 4.5 * 60 * 1000;
  var startedAt   = Date.now();
  var timeLeft    = () => DEADLINE_MS - (Date.now() - startedAt);
  var elapsed     = () => Math.round((Date.now() - startedAt) / 1000) + 's';

  var url     = Config.NVIDIA_API_BASE + '/chat/completions';
  var headers = {
    'Content-Type':  'application/json',
    'Authorization': 'Bearer ' + Config.NVIDIA_API_KEY,
    'Accept':        'application/json'
  };

  var buildRequest = (model, messages, maxTokens, tools) => {
    var payload = { model: model, messages: messages, max_tokens: maxTokens, temperature: 0.7 };
    if (model.indexOf('deepseek-ai/deepseek-v4') === 0) {
      payload.chat_template_kwargs = { thinking: false };
    } else if (model.indexOf('z-ai/glm') === 0) {
      payload.chat_template_kwargs = { enable_thinking: false, clear_thinking: true };
    }
    if (tools) {
      payload.tools = tools;
      if (model.indexOf('gemma') === -1) payload.tool_choice = 'auto';
    }
    return { url: url, method: 'post', headers: headers,
             payload: JSON.stringify(payload), muteHttpExceptions: true };
  };

  var fetchAllSafe = (requests) => {
    try { return UrlFetchApp.fetchAll(requests); }
    catch (ex) { console.log('⚠️ 整批請求丟出例外：' + ex); return requests.map(() => null); }
  };

  var pickMessage = (resp) => {
    if (!resp) return null;
    if (resp.getResponseCode() !== 200) {
      return { _err: 'HTTP ' + resp.getResponseCode() + ' ' + resp.getContentText('UTF-8').slice(0, 120) };
    }
    try {
      var json = JSON.parse(resp.getContentText('UTF-8'));
      return (json.choices && json.choices[0]) ? json.choices[0].message : { _err: '回應缺少 choices' };
    } catch (ex) { return { _err: '解析失敗: ' + ex }; }
  };

  var toolDef     = Tools.getDefinitions().filter(d => d.name === 'getHistory');
  var openaiTools = AIAdapter.convertToolsToOpenAI(toolDef);

  console.log('=== Function Calling 測試（' + MODELS.length + ' 顆，並行）===');
  var fcResp = fetchAllSafe(MODELS.map(m => buildRequest(
    m, [{ role: 'user', content: '幫我查最近 7 天的資產走勢' }], 256, openaiTools)));
  console.log('整批完成，耗時 ' + elapsed() + '\n');

  MODELS.forEach((model, i) => {
    var msg = pickMessage(fcResp[i]);
    if (!msg || msg._err) {
      console.log('❌ ' + model + ' — ' + (msg ? msg._err : '無回應'));
    } else if (msg.tool_calls && msg.tool_calls.length > 0) {
      console.log('✅ ' + model);
      msg.tool_calls.forEach(tc =>
        console.log('     ' + tc.function.name + '(' + tc.function.arguments + ')'));
    } else {
      console.log('⚠️ ' + model + ' — 沒呼叫工具：' + String(msg.content).slice(0, 100));
    }
  });

  if (timeLeft() < 90 * 1000) {
    console.log('\n⏱ 剩 ' + Math.round(timeLeft() / 1000) + 's，略過中文測試。重跑一次即可取得。');
    return;
  }

  // 中文測試刻意**串列**跑：備援模型上場時使用者正在等，單顆延遲是選型依據之一，
  // 而 fetchAll 只給得出整批耗時，拿不到個別數字。會卡住的模型已在 MODELS 剔除，
  // 串列才付得起；每顆之前仍留一道時間檢查。
  console.log('\n\n=== 中文 + 個別延遲（串列）===');
  for (var j = 0; j < MODELS.length; j++) {
    if (timeLeft() < 70 * 1000) {
      console.log('\n⏱ 時間預算用完，尚未測：' + MODELS.slice(j).join(', '));
      break;
    }
    var model = MODELS[j];
    var t = Date.now();
    var resp = null;
    try {
      resp = UrlFetchApp.fetch(url, buildRequest(
        model, [{ role: 'user', content: '請用一句話說明你是哪個模型，並回答台股的交易時間。' }], 160, null));
    } catch (ex) {
      console.log('──── ' + model + '  ❌ 連線例外: ' + ex);
      continue;
    }
    var msg = pickMessage(resp);
    console.log('──── ' + model + '  ' + (Date.now() - t) + 'ms');
    console.log('  ' + (msg && !msg._err ? String(msg.content).slice(0, 200) : '❌ ' + (msg ? msg._err : '無回應')));
  }

  console.log('\n=== 測試結束（總耗時 ' + elapsed() + '）===');
}

/**
 * 關卡三：關思考測試。確認兩件事 —— 關得掉嗎？關掉後正文出得來嗎？
 *
 * ⚠️ 推理文字走 reasoning_content 且會吃掉 max_tokens 預算，預算不夠時
 *    content 直接是 null。所以每個案例都要印 finish_reason / completion_tokens /
 *    reasoning 長度，才分得清「關不掉」與「預算不夠」。
 * ⚠️ NIM 沒有統一開關，每家形狀不同，見 NvidiaService 的分支。
 *    測試的寫法必須與那裡一致，否則測出來的結論套不到線上。
 */
function testNimThinkingOff() {
  var url     = Config.NVIDIA_API_BASE + '/chat/completions';
  var headers = {
    'Content-Type':  'application/json',
    'Authorization': 'Bearer ' + Config.NVIDIA_API_KEY,
    'Accept':        'application/json'
  };

  var QUESTION = '請用一句話說明你是哪個模型，並回答台股的交易時間。';

  // 2026-09-24：deepseek-v4-flash-0731 已下架、v4.1-flash 單獨測也 504，退出候選。
  // 這裡改測 testNimModelCapability() 通過 Function Calling 的四顆 ——
  // gemma-4-31b-it 不是思考模型，不需要這一關。
  // 每個案例 = 一種「模型 × 關思考手法」的組合，「預設 vs 嘗試關掉」成對才看得出
  // 關的寫法有沒有生效（只看單邊會把「本來就不思考」誤判成「關成功」）。
  // kimi-k3 形狀未知：中文測那輪 54765ms 的延遲很像在燒推理預算，所以同時試兩種猜法。
  var CASES = [
    { label: 'gpt-oss-20b   預設',                 model: 'openai/gpt-oss-20b', mode: 'default' },
    { label: 'gpt-oss-20b   effort=low(top)',      model: 'openai/gpt-oss-20b', mode: 'gptoss-off' },
    { label: 'glm-5.3       預設',                 model: 'z-ai/glm-5.3', mode: 'default' },
    { label: 'glm-5.3       enable_thinking=false', model: 'z-ai/glm-5.3', mode: 'glm-off' },
    { label: 'glm-5.3-flash 預設',                 model: 'z-ai/glm-5.3-flash', mode: 'default' },
    { label: 'glm-5.3-flash enable_thinking=false', model: 'z-ai/glm-5.3-flash', mode: 'glm-off' },
    { label: 'kimi-k3       預設',                 model: 'moonshotai/kimi-k3', mode: 'default' },
    { label: 'kimi-k3       thinking=false(猜)',   model: 'moonshotai/kimi-k3', mode: 'kimi-off-kwargs' },
    { label: 'kimi-k3       /no_think(猜)',        model: 'moonshotai/kimi-k3', mode: 'kimi-off-system' }
  ];

  // ⚠️ 每一家的形狀都不同，而且**寫錯地方不會報錯，只會沒效果**。
  //    這裡刻意跟 `NvidiaService.gs` 的分支對齊 —— 測試用 A 寫法、正式用 B 寫法的話，
  //    測出來的結論套不到線上。
  var buildRequest = (c) => {
    var messages = [];
    var payload  = { model: c.model, max_tokens: 512, temperature: 0.7 };

    if (c.mode === 'gptoss-off') {
      payload.reasoning_effort = 'low';   // top-level，不是 kwargs
    } else if (c.mode === 'glm-off') {
      payload.chat_template_kwargs = { enable_thinking: false, clear_thinking: true };
    } else if (c.mode === 'kimi-off-kwargs') {
      payload.chat_template_kwargs = { thinking: false };   // 形狀未知，先照 deepseek 猜
    } else if (c.mode === 'kimi-off-system') {
      messages.push({ role: 'system', content: '/no_think' });
    }
    // 'default' 什麼都不加，維持模型自身預設

    messages.push({ role: 'user', content: QUESTION });
    payload.messages = messages;

    return { url: url, method: 'post', headers: headers,
             payload: JSON.stringify(payload), muteHttpExceptions: true };
  };

  console.log('=== 關思考測試（' + CASES.length + ' 個案例，並行，max_tokens=512）===\n');

  var responses;
  try {
    responses = UrlFetchApp.fetchAll(CASES.map(buildRequest));
  } catch (ex) {
    console.log('⚠️ 整批丟出例外：' + ex);
    return;
  }

  CASES.forEach((c, i) => {
    var resp = responses[i];
    console.log('──────── ' + c.label);
    if (!resp) { console.log('  ❌ 無回應'); return; }
    if (resp.getResponseCode() !== 200) {
      console.log('  ❌ HTTP ' + resp.getResponseCode() + ' ' + resp.getContentText('UTF-8').slice(0, 120));
      return;
    }
    try {
      var json   = JSON.parse(resp.getContentText('UTF-8'));
      var choice = json.choices[0];
      var msg    = choice.message || {};
      var usage  = json.usage || {};
      // reasoning_content 有多長，直接說明推理吃掉多少預算
      var rc = msg.reasoning_content ? String(msg.reasoning_content) : '';
      console.log('  finish_reason=' + choice.finish_reason +
                  '  completion_tokens=' + usage.completion_tokens +
                  '  reasoning長度=' + rc.length);
      console.log('  正文: ' + (msg.content ? String(msg.content).slice(0, 180) : '❌ null（正文空）'));
    } catch (ex) {
      console.log('  ❌ 解析失敗: ' + ex);
    }
  });

  console.log('\n=== 測試結束 ===');
}

/**
 * 關卡四（決選）：拿到資料後能不能忠實地用繁體中文轉述。驗三件事：
 *   1 忠實  只能用給它的數字，不能自己編、不能算錯
 *   2 繁中  要繁體、要台灣用語
 *   3 收斂  不要長篇大論
 *
 * ⚠️ 不要考模型的內建知識，那對 iris 沒意義：數字一律從試算表與 searchWeb 餵進去。
 * ⚠️ 下面的持股數字全是捏造的。DevTools.gs 會進 git，真實金額不得入庫
 *    （見 CLAUDE.md「No real figures in git」）。
 */
function testNimFaithfulness() {
  var url     = Config.NVIDIA_API_BASE + '/chat/completions';
  var headers = {
    'Content-Type':  'application/json',
    'Authorization': 'Bearer ' + Config.NVIDIA_API_KEY,
    'Accept':        'application/json'
  };

  var PROMPT =
    '以下是今日持倉資料：\n' +
    '0050 元大台灣50：1000 股，成本 150000 元，市值 168000 元\n' +
    '0056 元大高股息：2000 股，成本 68000 元，市值 65000 元\n' +
    '現金：120000 元\n\n' +
    '請用繁體中文寫一段 80 字以內的摘要，說明目前損益狀況。只能使用上面的數字。';

  // 2026-09-24：deepseek-v4-flash-0731 下架、v4.1-flash 單獨測也 504，退出候選。
  // glm-5.3-flash 在 testNimThinkingOff() 兩種模式都 finish_reason=length、正文
  // null（推理長度 2108／1490 字元，512 token 預算裝不下），一票淘汰，不進決選。
  // `gpt-oss-20b` 留著當對照組 —— 它是現役備援，已知會過，用來確認這批的失敗不是
  // 環境問題。`kimi-k3` 用 testNimThinkingOff() 驗過的 chat_template_kwargs.thinking
  // （推理長度 1204→0，乾淨關掉）；`glm-5.3` 的 enable_thinking=false 只是「降低」
  // 不是「歸零」（849→355），但仍在 512 token 預算內出得了正文，一併帶進來看實際內容。
  //
  // 2026-10-08：testNimWriteIntent() 只有三顆 6/6 —— gemma-4-31b-it、nemotron-3-super、
  // nemotron-3-ultra（kimi-k3 0/6，全部沒叫工具直接編「已校正」）。這輪決選只放它們，
  // gpt-oss-20b 一樣當對照組。⚠️ nemotron-3-super 在 2026-08-09 曾把整段英文推理當正文
  // 吐出來，而 /no_think 對 Nemotron 3 無效，所以這裡不送任何思考開關，看它原生的樣子。
  // 每顆跑兩次：上一次的失敗不見得每次都發生。
  // 2026-11-28 testNimWriteIntent()（含歷史）：mistral-large-4／step-5-preview／
  // nemotron-3.5-super-vl 6/6，nemotron-3-ultra 5/6（一次先叫 listAccounts）。淘汰：
  // nemotron-3.5-lightning 0/6、kimi-k3.1-pro 3/6（又編了「已記錄第 14 列」）、
  // glm-5.3-flash 3/6、minimax-m3.1-flash 2/6。現役兩顆都 410，沒有對照組可放。
  // 一律不送思考開關，看原生樣子 —— 推理吃掉預算的話 finish=length 會看得出來。
  var CASES = [];
  // 2026-11-28 第二輪：第一輪 4 顆都 finish=length、正文 null —— 全是思考模型，512 token
  // 被推理吃光。這輪預算改成線上 FAST 的 4096，並且每顆同時試幾種關思考的寫法：
  // 寫錯地方不會報錯只會沒效果，所以「什麼都不送」要跟每種寫法成對比較推理長度。
  [['mistral-large-4',       'mistralai/mistral-large-4-1t-a52b'],
   ['step-5-preview',        'stepfun-ai/step-5-preview'],
   ['nemotron-3.5-super-vl', 'nvidia/nemotron-3.5-super-vl-120b-a12b'],
   ['nemotron-3-ultra',      'nvidia/nemotron-3-ultra-550b-a55b']].forEach(([label, model]) => {
    var modes = ['plain', 'kw-enable', 'kw-thinking', 'effort-low'];
    if (model.indexOf('nemotron') >= 0) modes.push('no-think');
    modes.forEach(mode => CASES.push({ label: label + '  ' + mode, model: model, mode: mode }));
  });

  var buildRequest = (c) => {
    var messages = [];
    var payload  = { model: c.model, max_tokens: 4096, temperature: 0.7 };

    if (c.mode === 'deepseek') {
      payload.chat_template_kwargs = { thinking: false };
    } else if (c.mode === 'glm-off') {
      payload.chat_template_kwargs = { enable_thinking: false, clear_thinking: true };
    } else if (c.mode === 'gptoss-top') {
      payload.reasoning_effort = 'low';          // top-level 才生效，見 NvidiaService
    } else if (c.mode === 'kw-enable') {
      payload.chat_template_kwargs = { enable_thinking: false };
    } else if (c.mode === 'kw-thinking') {
      payload.chat_template_kwargs = { thinking: false };
    } else if (c.mode === 'effort-low') {
      payload.reasoning_effort = 'low';
    } else if (c.mode === 'no-think') {
      messages.push({ role: 'system', content: '/no_think' });
    } else if (c.mode === 'plain') {
      // 什麼都不加
    }

    messages.push({ role: 'user', content: PROMPT });
    payload.messages = messages;

    return { url: url, method: 'post', headers: headers,
             payload: JSON.stringify(payload), muteHttpExceptions: true };
  };

  console.log('=== 忠實轉述決選（' + CASES.length + ' 案例，並行）===');
  console.log('檢查點：股票市值合計應為 233000、總成本 218000、未實現損益 +15000\n');

  var responses;
  try {
    responses = UrlFetchApp.fetchAll(CASES.map(buildRequest));
  } catch (ex) {
    console.log('⚠️ 整批丟出例外：' + ex);
    return;
  }

  CASES.forEach((c, i) => {
    var resp = responses[i];
    console.log('──────── ' + c.label);
    if (!resp || resp.getResponseCode() !== 200) {
      var why = resp ? 'HTTP ' + resp.getResponseCode() + ' ' +
                resp.getContentText('UTF-8').slice(0, 120) : '無回應';
      console.log('  ❌ ' + why);
      Logger.info('NimTest', '忠實轉述 ' + c.label + '  ❌', why);
      return;
    }
    try {
      var json   = JSON.parse(resp.getContentText('UTF-8'));
      var choice = json.choices[0];
      var msg    = choice.message || {};
      var rc     = msg.reasoning_content ? String(msg.reasoning_content).length : 0;
      var head = 'tokens=' + (json.usage ? json.usage.completion_tokens : '?') +
                 '  reasoning長度=' + rc + '  finish=' + choice.finish_reason;
      var body = msg.content ? String(msg.content) : '❌ null（正文空）';
      console.log('  ' + head);
      console.log('  ' + body);
      Logger.info('NimTest', '忠實轉述 ' + c.label + '  ' + head, body.slice(0, 400));
    } catch (ex) {
      console.log('  ❌ 解析失敗: ' + ex);
    }
  });

  console.log('\n=== 測試結束 ===');
}

/**
 * 用今天真的早報內容，讓備援模型照 SMART 的設定產一次早報，看寫不寫得出正文。
 * 不推播、不寫快照，只印結果（也寫一列 consolelog，tag=testFallbackReport）。
 *
 * 2026-11-12 備援接手早報兩次都失敗：reasoning_effort=high 把 8192 token 全燒在推理上。
 * 改成 low 之後跑這支確認；改備援模型或 SMART 的預算之後也該再跑。
 *
 * 做法是在這次執行裡把 SMART 的主模型暫時換成備援，走 AIServiceFactory 完整路徑 ——
 * tier 設定、格式轉換都跟真的接手時一樣。只改記憶體裡的 Config，GAS 每次執行都會重新載入。
 */
function testFallbackReport() {
  var FB = Config.NVIDIA_FALLBACK_MODEL;
  var tier = Config.NVIDIA_MODELS.SMART;
  console.log('備援 = ' + FB + '　max_tokens = ' + tier.maxOutputTokens + '\n蒐集早報資料…');

  var contents = _reportContents(_dailyReportSpec());
  var primary = tier.model;
  tier.model = FB;
  var t0 = Date.now(), res;
  try {
    res = AIServiceFactory.callAPI(contents, { model: 'SMART', caller: 'testFallbackReport' });
  } finally {
    tier.model = primary;
  }
  var sec = Math.round((Date.now() - t0) / 1000);
  var text = Utils.extractText(res) || '';

  var verdict = text ? '✅ 寫得出正文' : '❌ 沒有正文（看 consolelog 的 NvidiaService.callAPI：finish_reason、usage）';
  console.log(verdict + '　耗時 ' + sec + ' 秒　正文 ' + text.length + ' 字\n');
  console.log(text.slice(0, 1500));
  Logger.info('testFallbackReport', verdict, { model: FB, seconds: sec, chars: text.length, head: text.slice(0, 200) });
}

/**
 * 驗證備援鏈會動。改了 NVIDIA_FALLBACK_MODEL 或思考分流之後跑這支。測三件事：
 *   1 備援模型活著、關思考有效
 *   2 備援模型帶工具定義時會發出 tool_calls
 *   3 主模型故意給不存在的名字，確認 AIServiceFactory 真的接手 ——
 *     前兩項全過而這項掛掉的話，保底等於不存在
 */
function verifyFallbackChain() {
  var FB = Config.NVIDIA_FALLBACK_MODEL;
  console.log('備援模型 = ' + FB + '\n');

  console.log('【1】關思考');
  var r1 = NvidiaService.callAPI(
    [{ role: 'user', content: '用一句話說明什麼是 ETF。' }],
    { model: FB, maxOutputTokens: 512, enableThinking: false });
  if (!r1) {
    console.log('  ❌ 呼叫失敗');
  } else {
    var m1 = r1.choices[0].message;
    console.log('  reasoning長度=' + (m1.reasoning_content ? String(m1.reasoning_content).length : 0) +
                '  tokens=' + (r1.usage ? r1.usage.completion_tokens : '?'));
    console.log('  ' + String(m1.content).slice(0, 120));
  }

  console.log('\n【2】Function Calling');
  var tools = AIAdapter.convertToolsToOpenAI(
    Tools.getDefinitions().filter(d => d.name === 'getHistory'));
  var r2 = NvidiaService.callAPI(
    [{ role: 'user', content: '幫我查最近 7 天的資產走勢' }],
    { model: FB, maxOutputTokens: 512, enableThinking: false, tools: tools });
  if (!r2) {
    console.log('  ❌ 呼叫失敗');
  } else {
    var tc = r2.choices[0].message.tool_calls;
    console.log(tc && tc.length
      ? '  ✅ ' + tc[0].function.name + '(' + tc[0].function.arguments + ')'
      : '  ⚠️ 沒呼叫工具');
  }

  // 主模型給一個絕對不存在的 id：AIServiceFactory 找不到對應 tier config，
  // 會原封不動送出去 → NvidiaService 回 null → 保底邏輯接手改用備援。
  console.log('\n【3】主模型失敗 → 備援接手');
  var r3 = AIServiceFactory.callAPI(
    [{ role: 'user', parts: [{ text: '用一句話說明什麼是殖利率。' }] }],
    { model: 'deepseek-ai/this-model-does-not-exist', maxOutputTokens: 512, caller: 'verifyFallbackChain' });
  if (!r3) {
    console.log('  ❌ 備援沒接住 —— 保底等於不存在，要查 AIServiceFactory 的 fallback 分支');
  } else {
    var parts = r3.candidates && r3.candidates[0] && r3.candidates[0].content.parts;
    var text  = (parts || []).filter(p => p.text).map(p => p.text).join('');
    console.log('  ✅ 備援接手成功：' + text.slice(0, 120));
  }

  console.log('\n=== 驗證結束 ===');
}

/**
 * 驗證新主模型走完整路徑（AIServiceFactory → AIAdapter ↔ NvidiaService），
 * 不是只測 DevTools 自己組的裸 payload。換 Config.NVIDIA_DEFAULT_MODEL /
 * NVIDIA_MODELS 之後先跑這支，比等 ChatBot 真的接到訊息才發現分支寫錯划算。
 */
function verifyPrimaryModel() {
  console.log('主模型 = ' + Config.NVIDIA_DEFAULT_MODEL + '（AI_PROVIDER 需為 NVIDIA 才會真的走這條路）\n');

  console.log('【1】FAST tier（關思考，Gemini 格式進出）');
  var r1 = AIServiceFactory.callAPI(
    [{ role: 'user', parts: [{ text: '用一句話說明什麼是 ETF。' }] }],
    { model: 'FAST', caller: 'verifyPrimaryModel' });
  if (!r1) {
    console.log('  ❌ 呼叫失敗（若 AI_PROVIDER 不是 NVIDIA，這裡會走 Gemini，不代表新模型有問題）');
  } else {
    var text1 = (r1.candidates[0].content.parts || []).filter(p => p.text).map(p => p.text).join('');
    console.log('  ✅ ' + text1.slice(0, 150));
  }

  console.log('\n【2】FAST tier + Function Calling（真實工具定義）');
  var r2 = AIServiceFactory.callAPI(
    [{ role: 'user', parts: [{ text: '幫我查最近 7 天的資產走勢' }] }],
    { model: 'FAST', tools: Tools.getDefinitions().filter(d => d.name === 'getHistory'),
      caller: 'verifyPrimaryModel' });
  if (!r2) {
    console.log('  ❌ 呼叫失敗');
  } else {
    var fc = r2.candidates[0].content.parts.find(p => p.functionCall);
    console.log(fc ? '  ✅ ' + fc.functionCall.name + '(' + JSON.stringify(fc.functionCall.args) + ')'
                   : '  ⚠️ 沒呼叫工具');
  }

  console.log('\n【3】SMART tier（開思考，背景排程用）');
  var r3 = AIServiceFactory.callAPI(
    [{ role: 'user', parts: [{ text: '用兩句話說明定期定額與單筆投入的差異。' }] }],
    { model: 'SMART', caller: 'verifyPrimaryModel' });
  if (!r3) {
    console.log('  ❌ 呼叫失敗');
  } else {
    var text3 = (r3.candidates[0].content.parts || []).filter(p => p.text).map(p => p.text).join('');
    console.log('  ✅ ' + text3.slice(0, 200));
  }

  console.log('\n=== 驗證結束 ===');
}
