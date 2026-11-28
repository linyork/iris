/**
 * NvidiaService — NVIDIA NIM API 底層通訊（OpenAI 相容格式）
 *
 * 接收 OpenAI 格式 messages，回傳 OpenAI 格式 response。
 * 格式轉換由 AIAdapter 負責，此層純 I/O。
 *
 * 思考模式依模型廠商分流。**NIM 沒有統一開關，每家形狀都不一樣**：
 *   google/gemma*            → 非思考模型，什麼都不送（現役預設，2026-10-08 起）；帶工具時也不送 tool_choice
 *   moonshotai/kimi*         → chat_template_kwargs.{thinking(bool)}（2026-09-24～10-08 的主模型，已退役：會不叫工具直接編「已記錄」）
 *   deepseek-ai/deepseek-v4* → chat_template_kwargs.{thinking(bool)[, reasoning_effort]}（已退役，保留分支備查——同家族日後可能再上架）
 *   z-ai/glm*                → chat_template_kwargs.{enable_thinking, clear_thinking}（實測只降低推理量，關不乾淨，見 Config.gs NVIDIA_MODELS 註解）
 *   openai/gpt-oss*          → **top-level** reasoning_effort（2026-11-18 下架，分支保留）
 *   mistralai/mistral-large-4* → **top-level** reasoning_effort=low（現役主模型，2026-11-28 起）
 *   stepfun-ai/step*         → **top-level** reasoning_effort=low
 *   nvidia/nemotron-3*       → **top-level** reasoning_effort=low，⚠️ 絕不送 enable_thinking=false
 *   minimaxai/*              → 無開關，恆為 reasoning 模式（該模型已退役，保留說明備查）
 *
 * ⚠️ DeepSeek V4 系列必須明確送出 chat_template_kwargs，否則 NIM 端會 hang（不是回錯，是不回）。
 *    因此該分支無論開或關思考都一定送出這個欄位，不可因 thinking=false 就省略。
 *    kimi 沒有實測過省略會不會 hang，比照辦理一樣一律送出。
 *
 * ⚠️ gpt-oss 的 reasoning_effort 只有放在 **top-level** 才生效。2026-08-05 實測，
 *    放進 chat_template_kwargs、或改用 system 訊息 `Reasoning: low`，推理量都不降反升
 *    （1036 → 1063 字元）；改成 top-level 後才真的降下來（→ 68 字元）。
 */
var NvidiaService = (() => {
    var service = {};

    service.callAPI = (messages, options) => {
        try {
            options = options || {};

            var modelName = options.model || Config.NVIDIA_DEFAULT_MODEL;
            var apiKey    = Config.NVIDIA_API_KEY;

            if (!apiKey) {
                Logger.error('NvidiaService.callAPI', '未設定 NVIDIA_API_KEY', 'Model=' + modelName);
                return null;
            }

            var url = Config.NVIDIA_API_BASE + '/chat/completions';

            var payload = {
                model:       modelName,
                messages:    messages,
                temperature: options.temperature !== undefined ? options.temperature : 0.7,
                max_tokens:  options.maxOutputTokens || 6144
            };

            // top_p — NVIDIA 官方範例對 deepseek-v4-flash 建議搭配 temperature 1.0 使用 0.95
            // （未指定就不送，維持各模型自身預設值）
            if (options.topP !== undefined) {
                payload.top_p = options.topP;
            }

            // 思考模式控制
            if (modelName.indexOf('moonshotai/kimi') === 0) {
                // kimi-k3：實測 chat_template_kwargs.thinking 是有效的布林開關
                // （2026-09-24 find-nim-model：thinking=false 時推理長度乾淨歸零）。
                // 形狀與 deepseek-v4 相同，但 reasoning_effort 欄位未驗證過，故不送。
                payload.chat_template_kwargs = { thinking: options.enableThinking === true };
            } else if (modelName.indexOf('deepseek-ai/deepseek-v4') === 0) {
                // DeepSeek V4 系列：thinking 為布林開關，開啟時附 reasoning_effort。
                // 這個欄位一定要送 —— 缺了 NIM 會 hang 住不回應（見檔頭警告）。
                var dsThinking = options.enableThinking === true;
                payload.chat_template_kwargs = { thinking: dsThinking };
                if (dsThinking) payload.chat_template_kwargs.reasoning_effort = 'high';
            } else if (modelName.indexOf('z-ai/glm') === 0) {
                var glmThinking = options.enableThinking === true;
                payload.chat_template_kwargs = {
                    enable_thinking: glmThinking,
                    clear_thinking:  !glmThinking
                };
            } else if (modelName.indexOf('openai/gpt-oss') === 0) {
                // gpt-oss 沒有 on/off，只有強度。位置必須是 top-level，見檔頭警告。
                // ⚠️ 一律 low，不看 enableThinking。以前 SMART 給 high：2026-11-12 gemma 404
                //    一整天，備援接手早報兩次，兩次都把 8192 token 全燒在推理上（約 280 秒、
                //    finish_reason=length），正文一個字都沒有。預算也加不上去：8192 token
                //    就花了 280 秒，NIM 300 秒放棄、GAS 360 秒砍執行。
                //    備援的工作是「收得到」，不是「寫得好」。實測入口：DevTools 的 testFallbackReport。
                payload.reasoning_effort = 'low';
            } else if (modelName.indexOf('mistralai/mistral-large-4') === 0 ||
                       modelName.indexOf('stepfun-ai/step') === 0 ||
                       modelName.indexOf('nvidia/nemotron-3') === 0) {
                // 這三家都是思考模型，關不乾淨或不能關，只能壓強度。2026-11-28 find-nim-model：
                //   mistral-large-4：不送 3364 token 推理；low → 約 900，寫入意圖 6/6。
                //   step-5：不送約 1900；low → 約 1000。
                //   nemotron-3：chat_template_kwargs.enable_thinking=false 推理確實歸零，
                //     但寫入意圖掉到 0/6（super-vl）、3/6（ultra），全部照工具輸出格式編
                //     「已記錄第 13 列」—— 推理歸零的代價是不叫工具。所以這裡只壓強度。
                // 跟 gpt-oss 一樣一律 low、不看 enableThinking：報告的預算燒光比淺一點更糟。
                payload.reasoning_effort = 'low';
            }

            // Function Calling（OpenAI Tools 格式）
            if (options.tools && options.tools.length > 0) {
                payload.tools = options.tools;
                if (modelName.indexOf('gemma') === -1) {
                    payload.tool_choice = 'auto';
                }
            }

            var fetchOptions = {
                method:  'post',
                headers: {
                    'Content-Type':  'application/json',
                    'Authorization': 'Bearer ' + apiKey,
                    'Accept':        'application/json'
                },
                payload:            JSON.stringify(payload),
                muteHttpExceptions: true
            };

            // 重試策略：首次 + 2 次退避重試（2s → 4s），但**每次重試前先看錶**。
            // deepseek-v4-flash 在 NIM 上很熱門，實測會回 503 ResourceExhausted 與 504，
            // 也會直接把連線斷掉 —— 後者讓 UrlFetchApp.fetch 直接丟例外而非回傳狀態碼。
            // 舊版沒有逐次 try/catch，這類連線層失敗會一路衝到最外層 catch，
            // 等於「最該重試的情況反而一次都不重試」。這裡把例外也納入可重試範圍。
            //
            // ⚠️ 次數不是重試的前提，**時間**才是。NIM 的 gateway 逾時約 300s，GAS 執行
            //    上限 360s —— 兩個數字近到「一次慢速失敗就吃光整個執行預算」。2026-08-07
            //    早報就是這樣沒的：09:41:20 送出、09:46:23 才回 504（單次 303s），退避 2s
            //    後開第二次，45 秒後整支執行被 GAS 砍掉。第 2 次的重試 log 沒有、最終失敗的
            //    ERROR 沒有、備援模型一次都沒輪到 —— 因為那個砍攔不到（見 Utils 執行時間預算）。
            //
            //    所以重試的條件是「剩餘預算裝得下：退避 + 再一次和剛才一樣慢的呼叫 + 收尾」。
            //    裝不下就直接回 null，把剩下的時間讓給 AIServiceFactory 的備援模型 ——
            //    換一顆沒過載的模型，遠比對同一顆過載的再問一次值得。
            //    UrlFetchApp 沒有 timeout 參數，單次呼叫要多慢就多慢，事前擋不住，
            //    只能在「要不要再花一次」這個決策點上把關。
            var MAX_ATTEMPTS = 3;
            var RESERVE_MS   = 45000; // 留給呼叫端收尾：推播、寫 log
            var response = null;

            for (var attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
                var responseCode = 0;
                var failReason   = '';
                var attemptStart = Date.now();

                try {
                    response     = UrlFetchApp.fetch(url, fetchOptions);
                    responseCode = response.getResponseCode();
                    if (responseCode === 200) break;

                    // 4xx（429 除外）屬請求本身的問題，重試無意義
                    if (responseCode !== 429 && responseCode < 500) {
                        Logger.error('NvidiaService.callAPI',
                            'API 錯誤碼: ' + responseCode + '（不可重試）',
                            'Model=' + modelName + ' | ' + response.getContentText());
                        return null;
                    }
                    failReason = 'HTTP ' + responseCode;
                } catch (fetchEx) {
                    // 連線被斷／逾時／DNS 失敗 —— 過載時最常見的形態，值得重試
                    response   = null;
                    failReason = '連線例外: ' + fetchEx;
                }

                var attemptMs = Date.now() - attemptStart;

                if (attempt === MAX_ATTEMPTS) {
                    Logger.error('NvidiaService.callAPI',
                        'API 呼叫最終失敗（已試 ' + MAX_ATTEMPTS + ' 次）',
                        'Model=' + modelName + ' | ' + failReason);
                    return null;
                }

                var waitMs = 2000 * Math.pow(2, attempt - 1);

                // 下一次至少會和這次一樣慢 —— 過載不會因為等了 2 秒就變快
                var needMs = waitMs + attemptMs + RESERVE_MS;
                var leftMs = Utils.execTimeLeftMs();
                if (leftMs < needMs) {
                    Logger.warning('NvidiaService.callAPI',
                        failReason + '，時間預算不足，放棄重試（讓備援接手）',
                        'Model=' + modelName + ' | 本次耗時=' + attemptMs +
                        'ms | 剩餘=' + leftMs + 'ms | 需要≈' + needMs + 'ms');
                    return null;
                }

                Logger.warning('NvidiaService.callAPI',
                    failReason + '，第 ' + attempt + '/' + MAX_ATTEMPTS + ' 次後重試（等待 ' + waitMs + 'ms）',
                    'Model=' + modelName + ' | 本次耗時=' + attemptMs + 'ms | 剩餘=' + leftMs + 'ms');
                Utilities.sleep(waitMs);
            }

            var parsedResponse = JSON.parse(response.getContentText('UTF-8'));

            // 200 但沒有 choices —— NIM 過載時偶爾會回錯誤 body 卻帶 200。
            // 回 null 讓 AIServiceFactory 的備援模型接手，比丟例外有用。
            if (!parsedResponse || !parsedResponse.choices || !parsedResponse.choices[0]) {
                Logger.error('NvidiaService.callAPI', '回應缺少 choices',
                    'Model=' + modelName + ' | ' + response.getContentText().slice(0, 300));
                return null;
            }

            var choice = parsedResponse.choices[0];
            if (choice.finish_reason === 'length') {
                Logger.warning('NvidiaService.callAPI', 'AI 回應因 token 上限被截斷', 'Model=' + modelName);
            }

            Logger.info('NvidiaService.callAPI', '使用模型: ' + modelName, {
              finish_reason: choice.finish_reason,
              usage:         parsedResponse.usage || null,
              hasToolCalls:  !!(choice.message && choice.message.tool_calls),
              thinking:      options.enableThinking === true
            });
            return parsedResponse;
        } catch (error) {
            Logger.error('NvidiaService.callAPI', '呼叫失敗', error);
            return null;
        }
    };

    return service;
})();
