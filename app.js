/* LiveNote AI 탭 앱 (독립 실행, PC 불필요)
 * - 음성 인식: Soniox 실시간 WebSocket (브라우저 연결은 프로토콜 목록에 키를 넣는 방식)
 * - 번역·회의록·실시간 요약: Groq 또는 OpenAI Chat Completions를 브라우저에서 직접 호출
 * - 녹음: 마이크 소리를 WAV로 저장 (녹음 파일 전사 기능은 없습니다)
 * PC 프로그램(meeting_translator.py)의 프롬프트와 문장 분리 규칙을 그대로 옮겼습니다.
 */
(function (root) {
  "use strict";

  const SONIOX_URL = "wss://stt-rt.soniox.com/transcribe-websocket";
  const SONIOX_MODEL = "stt-rt-v6";
  const SR = 16000;
  const CHUNK = 3200;                 // 0.2초 분량
  // 문장 단위 자막: 문장 부호가 나올 때까지 기다리고, 부호 없이 길게 멈출 때만 확정합니다
  const GROQ_PAUSE_FLUSH_MS = 5000; // Groq(구간 전사)은 5초 멈출 때만 문장 확정 (말 중간 끊김 방지)
  const PENDING_FLUSH_MS = 2500;      // 부호 없이 이만큼 멈추면 그때까지의 말을 한 문장으로 확정 (말 중간 끊김 방지)
  const MAX_PENDING_TEXT_LEN = 200;   // 이 글자 수를 넘기면 강제로 확정 (매우 긴 말 대비)
  const SUMMARY_BLOCK_SENTENCES = 6;  // PC 앱과 같은 요약 구간 기준
  const SUMMARY_BLOCK_MS = 90000;
  const MINUTES_PART_CHARS = 2000;    // 긴 회의는 이 길이로 나눠 요약한 뒤 합칩니다

  const PROVIDERS = {
    groq: {
      label: "Groq (무료 모델 있음)",
      url: "https://api.groq.com/openai/v1/chat/completions",
      models: ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3-32b"],
    },
    openai: {
      label: "OpenAI",
      url: "https://api.openai.com/v1/chat/completions",
      models: ["gpt-4o-mini", "gpt-4o"],
    },
    gemini: {
      label: "Google Gemini",
      url: "https://generativelanguage.googleapis.com/v1beta/models",
      models: ["gemini-3.5-flash-lite"],   // PC 앱과 같은 모델 (구버전 2.5는 신규 사용자에게 중단됨)
    },
  };
  const TARGET_LANGS = ["한국어", "English", "日本語", "中文", "Español"];
  const NO_TRANSLATE = "번역 안 함";
  const SRC_LANGS = { auto: "자동 감지", ko: "한국어", en: "English", ja: "日本語", zh: "中文" };

  /* ---------- 순수 함수 (테스트 가능) ---------- */

  // PC 앱 _split_complete_sentences와 같은 규칙
  function splitSentences(text) {
    const cleaned = String(text || "").replace(/\s+/g, " ").trim();
    if (!cleaned) return { completed: [], remainder: "" };
    const parts = cleaned.split(/(?<=[.?!。？！])\s+/);
    const completed = [];
    let remainder = "";
    parts.forEach((raw, idx) => {
      const part = raw.trim();
      if (!part) return;
      const isLast = idx === parts.length - 1;
      if (!isLast || /[.?!。？！]$/.test(part)) completed.push(part);
      else remainder = part;
    });
    return { completed, remainder };
  }

  function languageHints(srcCode) {
    if (srcCode && srcCode !== "auto") return [srcCode];
    return ["ko", "en", "ja", "zh"];
  }

  function translationPrompt(text, targetLang, recentContext) {
    const ctx = (recentContext || []).slice(-2).filter(Boolean);
    const block = ctx.length
      ? "Previous utterances (context only, do NOT translate them):\n" + ctx.map((c) => "- " + c).join("\n") + "\n\n"
      : "";
    return (
      `You are a professional simultaneous interpreter. Translate the utterance below into ${targetLang}.\n` +
      "Keep the meaning, tone and terminology accurate and the sentence natural.\n" +
      "Output ONLY the translated sentence, with no quotes, notes or explanations.\n\n" +
      `${block}Utterance: ${text}`
    );
  }

  function summaryPrompt(block, lang) {
    const body = block.map((b) => `[${b.time}] ${b.text}`).join("\n");
    return (
      `다음은 회의 녹취의 한 구간입니다. 반드시 **${lang}**로만, 핵심 내용을 2~3개의 짧은 불릿(•)으로 요약하세요.\n` +
      "녹취에 없는 내용은 쓰지 마세요. 요약 문장만 출력하세요.\n\n" +
      body
    );
  }

  function minutesPrompt(transcriptText, minutesLang) {
    return (
      "당신은 전문 회의록 작성 비서입니다. 아래 녹취록을 바탕으로 " +
      `반드시 **${minutesLang}**로만 깔끔하고 읽기 쉬운 회의록(Markdown 형식)을 작성하세요.\n` +
      `원문이나 번역문이 다른 언어라도 회의록의 모든 제목과 본문은 반드시 ${minutesLang}로 작성해야 합니다.\n` +
      "녹취록에 없는 내용을 지어내지 마세요.\n\n" +
      "다음 4개 섹션을 포함하세요:\n" +
      "## 1. 핵심 요약\n## 2. 주요 논의 안건 및 내용\n## 3. 결정 사항\n## 4. 액션 아이템 (할 일 / 담당자)\n\n" +
      "서식 규칙: 표(|)와 <br> 태그는 쓰지 마세요. 항목은 '- **항목명**: 내용' 형식의 불릿으로만 쓰세요. " +
      "하위 내용은 들여쓴 불릿으로 쓰세요. 결정 사항과 액션 아이템이 없으면 '없음'이라고 한 줄 쓰세요.\n\n" +
      `[녹취록]\n${transcriptText}`
    );
  }

  function partNotesPrompt(partText, lang) {
    return (
      `아래는 회의 녹취록의 일부입니다. 반드시 **${lang}**로만, 중요한 내용·결정·할 일을 불릿(-)으로 정리하세요.\n` +
      "녹취에 없는 내용은 쓰지 마세요.\n\n" + partText
    );
  }

  // 녹취록을 글자 수 기준으로 나눕니다 (PC 앱 build_minutes_chunked와 같은 방식)
  function splitTranscript(entries) {
    const parts = [];
    let current = "";
    for (const e of entries) {
      const line = `[${e.time}] ${e.original}\n`;
      if (current && current.length + line.length > MINUTES_PART_CHARS) {
        parts.push(current);
        current = "";
      }
      current += line;
    }
    if (current) parts.push(current);
    return parts;
  }

  // Soniox 응답 토큰 → {finals, interim}. 번역 토큰은 제외합니다.
  // <end>, <fin> 같은 제어 토큰은 글자가 아니므로 화면에 넣지 않습니다
  function isControlToken(text) { return /^\s*<[^>]+>\s*$/.test(String(text || "")); }

  function parseSonioxTokens(data) {
    const tokens = (data.tokens || []).filter((t) => {
      const st = t.translation_status || "none";
      return (st === "none" || st === "original") && !isControlToken(t.text);
    });
    const finals = tokens.filter((t) => t.is_final).map((t) => t.text || "").join("").trim();
    const interim = tokens.filter((t) => !t.is_final).map((t) => t.text || "").join("").trim();
    return { finals, interim };
  }

  function encodeWav(int16Parts, sampleRate) {
    let total = 0;
    int16Parts.forEach((p) => (total += p.length));
    const buffer = new ArrayBuffer(44 + total * 2);
    const view = new DataView(buffer);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, "RIFF"); view.setUint32(4, 36 + total * 2, true); writeStr(8, "WAVE");
    writeStr(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    writeStr(36, "data"); view.setUint32(40, total * 2, true);
    let off = 44;
    int16Parts.forEach((p) => { for (let i = 0; i < p.length; i++, off += 2) view.setInt16(off, p[i], true); });
    return new Blob([buffer], { type: "audio/wav" });
  }

  function buildMarkdown(data) {
    const lines = ["# 실시간 회의 기록", "", `- 날짜: ${data.startedAt}`, ""];
    if (data.summaries && data.summaries.length) {
      lines.push("## 실시간 요약", "");
      data.summaries.forEach((s) => lines.push(`### ${s.range}`, "", s.text, ""));
    }
    if (data.minutes) lines.push("---", "", data.minutes, "");
    lines.push("## 자막 기록", "");
    data.entries.forEach((e) => {
      lines.push(`- [${e.time}] ${e.original}`);
      if (e.translation) lines.push(`  - ${e.translation}`);
    });
    return lines.join("\n") + "\n";
  }

  // 탭에서 내보낸 기록(.md)을 다시 읽습니다 (buildMarkdown 형식)
  function parseRecordMd(text) {
    const lines = String(text || "").split(/\r?\n/);
    const entries = [], summaries = [], minutesLines = [];
    let mode = null, cur = null;
    for (const line of lines) {
      if (line.startsWith("## 자막 기록")) { mode = "entries"; continue; }
      if (line.startsWith("## 실시간 요약")) { mode = "summary"; continue; }
      if (line === "---" && (mode === null || mode === "summary")) { mode = "minutes"; continue; }
      if (mode === "entries") {
        const m = /^- \[([^\]]+)\] (.*)$/.exec(line);
        if (m) { entries.push({ id: entries.length + 1, time: m[1], original: m[2], translation: "" }); continue; }
        const t = /^  - (.*)$/.exec(line);
        if (t && entries.length) entries[entries.length - 1].translation = t[1];
      } else if (mode === "summary") {
        if (line.startsWith("### ")) { cur = { range: line.slice(4), text: "" }; summaries.push(cur); }
        else if (cur && line.trim()) cur.text += (cur.text ? "\n" : "") + line;
      } else if (mode === "minutes") {
        minutesLines.push(line);
      }
    }
    summaries.forEach((s) => { s.text = s.text.trim(); });
    return { entries, summaries, minutes: minutesLines.join("\n").trim() };
  }

  /* ---------- LLM 호출 ---------- */

  async function callLLM(provider, model, key, prompt, fetchImpl) {
    const doFetch = fetchImpl || root.fetch.bind(root);
    const isGemini = provider === "gemini";
    const url = isGemini ? `${PROVIDERS.gemini.url}/${model}:generateContent` : PROVIDERS[provider].url;
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await doFetch(url, isGemini ? {
        method: "POST",
        headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2 } }),
      } : {
        method: "POST",
        headers: { "Authorization": "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0.2 }),
      });
      if (res.status === 429) {  // 분당 한도: 잠깐 기다렸다가 다시 시도 (PC 앱과 같은 방식)
        await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)));
        continue;
      }
      if (!res.ok) {
        let detail = "";
        try { detail = (await res.json()).error?.message || ""; } catch (e) {}
        throw new Error(`${res.status} ${detail}`.trim());
      }
      const body = await res.json();
      const text = isGemini
        ? (body.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("")
        : body.choices?.[0]?.message?.content;
      return String(text || "").trim();
    }
    throw new Error("요청 한도를 넘었습니다. 잠시 뒤 다시 시도하세요.");
  }

  async function buildMinutes(entries, opts) {
    const { provider, model, key, lang, fetchImpl } = opts;
    const parts = splitTranscript(entries);
    if (parts.length <= 1) {
      return callLLM(provider, model, key, minutesPrompt(parts[0] || "", lang), fetchImpl);
    }
    const notes = [];
    for (const part of parts) {
      notes.push(await callLLM(provider, model, key, partNotesPrompt(part, lang), fetchImpl));
    }
    return callLLM(provider, model, key, minutesPrompt(notes.join("\n\n"), lang), fetchImpl);
  }

  /* ---------- 음성 인식 엔진 (v2: Soniox · Deepgram · Groq Whisper) ---------- */
  const DEEPGRAM_BASE = "wss://api.deepgram.com/v1/listen";
  const GROQ_STT_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
  const GROQ_STT_MODEL = "whisper-large-v3";   // PC 앱과 같은 모델 (한국어 품질 우선)
  const WHISPER_MIN_SEC = 2.5;                 // PC 앱 v2.15와 같은 구간 길이
  const WHISPER_MAX_SEC = 6.0;
  const WHISPER_SILENCE_SEC = 0.3;
  const WHISPER_SILENCE_RMS = 0.0015;
  const WHISPER_NO_SPEECH = 0.85;              // 말이 아닌 구간(무음·잡음) 제외 기준
  const STT_ENGINES = {
    soniox: "Soniox (실시간 스트리밍)",
    deepgram: "Deepgram (실시간 스트리밍 · 가입 시 무료 크레딧)",
    groq: "Groq Whisper (구간 전사 · 무료 티어)",
  };

  function deepgramUrl(src) {
    const lang = src && src !== "auto" ? src : "multi";
    const q = new URLSearchParams({
      model: "nova-3", language: lang, smart_format: "true", punctuate: "true",
      encoding: "linear16", sample_rate: String(SR), channels: "1", interim_results: "true",
    });
    return DEEPGRAM_BASE + "?" + q.toString();
  }

  function parseDeepgramMessage(data) {
    if (!data || data.type !== "Results" || !data.channel) return null;
    const alt = (data.channel.alternatives || [])[0] || {};
    return { text: String(alt.transcript || "").trim(), isFinal: !!data.is_final };
  }

  // 마이크 끔: 소리 대신 무음을 보냅니다 (연결과 녹음 시간은 그대로 유지)
  function maskIfMuted(int16, muted) {
    if (muted) int16.fill(0);
    return int16;
  }

  function concatInt16(parts, total) {
    const out = new Int16Array(total);
    let off = 0;
    parts.forEach((p) => { out.set(p, off); off += p.length; });
    return out;
  }

  function rmsOf(int16) {
    if (!int16.length) return 0;
    let s = 0;
    for (let i = 0; i < int16.length; i++) { const v = int16[i] / 32768; s += v * v; }
    return Math.sqrt(s / int16.length);
  }

  // 말이 잠깐 멈추는 곳에서 구간을 끊어 Whisper에 보냅니다 (PC 앱의 quiet-cut 방식)
  class WhisperSegmenter {
    constructor() { this.parts = []; this.len = 0; this.hasSpeech = false; this.silentSec = 0; }
    push(int16) {
      const out = [];
      this.parts.push(int16);
      this.len += int16.length;
      if (rmsOf(int16) >= WHISPER_SILENCE_RMS) { this.hasSpeech = true; this.silentSec = 0; }
      else this.silentSec += int16.length / SR;
      const sec = this.len / SR;
      if ((this.hasSpeech && sec >= WHISPER_MIN_SEC && this.silentSec >= WHISPER_SILENCE_SEC) || sec >= WHISPER_MAX_SEC) {
        const seg = this.cut();
        if (seg) out.push(seg);
      }
      return out;
    }
    cut() {
      const had = this.hasSpeech;
      const seg = had ? concatInt16(this.parts, this.len) : null;
      this.parts = []; this.len = 0; this.hasSpeech = false; this.silentSec = 0;
      return seg;
    }
  }

  class GroqWhisperEngine {
    constructor(key, src, getContext, onText, onError, fetchImpl) {
      this.key = key; this.src = src; this.getContext = getContext;
      this.onText = onText; this.onError = onError;
      this.fetchImpl = fetchImpl || root.fetch.bind(root);
      this.seg = new WhisperSegmenter();
      this.chain = Promise.resolve();
    }
    sendAudio(int16) {
      this.seg.push(int16).forEach((s) => this.enqueue(s));
    }
    enqueue(seg) {
      this.chain = this.chain.then(() => this.transcribe(seg)).catch((e) => this.onError("음성 인식 오류: " + e.message));
    }
    async transcribe(seg) {
      const fd = new FormData();
      fd.append("file", encodeWav([seg], SR), "audio.wav");
      fd.append("model", GROQ_STT_MODEL);
      fd.append("response_format", "verbose_json");
      fd.append("temperature", "0");
      if (this.src && this.src !== "auto") fd.append("language", this.src);
      const ctx = this.getContext().join(" ").slice(-200);
      if (ctx) fd.append("prompt", ctx);
      let res = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        res = await this.fetchImpl(GROQ_STT_URL, { method: "POST", headers: { "Authorization": "Bearer " + this.key }, body: fd });
        if (res.status !== 429) break;
        await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)));
      }
      if (!res.ok) {
        let detail = "";
        try { detail = (await res.json()).error?.message || ""; } catch (e) {}
        throw new Error(`${res.status} ${detail}`.trim());
      }
      const body = await res.json();
      const segments = Array.isArray(body.segments) ? body.segments : null;
      const text = segments
        ? segments.filter((s) => (s.no_speech_prob ?? 0) <= WHISPER_NO_SPEECH).map((s) => s.text).join(" ")
        : (body.text || "");
      const clean = String(text).replace(/\s+/g, " ").trim();
      if (clean) this.onText(clean);
    }
    async finish() {
      const last = this.seg.cut();
      if (last) this.enqueue(last);
      await this.chain;
    }
  }

  /* ---------- 받아쓰기 세션 ---------- */

  class LiveSession {
    constructor(cfg, ui) {
      this.cfg = cfg;               // {sonioxKey, provider, llmKey, model, summaryModel, translate, target, src, minutesLang}
      this.ui = ui;                 // {onFinal, onTranslation, onInterim, onSummary, onStatus, onError, onEnd}
      this.entries = [];
      this.summaries = [];
      this.pending = "";
      this.pendingSince = 0;
      this.summaryBlock = [];
      this.summaryStarted = 0;
      this.recParts = [];
      this.ws = null;
      this.stream = null;
      this.ctx = null;
      this.proc = null;
      this.src = null;
      this.pcm = [];
      this.pcmLen = 0;
      this.timer = null;
      this.trChain = Promise.resolve();
      this.sumChain = Promise.resolve();
      this.startedAt = new Date();
      this.finished = null;
      this.stopping = false;
      this.muted = false;           // 마이크 끔 상태 (무음을 보냅니다)
    }

    get translating() { return !!this.cfg.translate && !!this.cfg.llmKey; }

    get engine() { return this.cfg.stt || "soniox"; }

    setMuted(value) { this.muted = !!value; }

    async start() {
      const eng = this.engine;
      const keyName = { soniox: "sonioxKey", deepgram: "deepgramKey", groq: "groqKey" }[eng];
      if (!keyName) throw new Error("알 수 없는 음성 인식 엔진입니다.");
      if (!this.cfg[keyName]) throw new Error(`설정에서 ${STT_ENGINES[eng].split(" (")[0]} API 키를 입력해 주세요.`);
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true },
      });
      this.ui.onStatus("연결 중…", "");

      if (eng === "groq") {
        // Groq Whisper는 연결 없이 구간마다 전사 요청을 보냅니다
        this.groq = new GroqWhisperEngine(this.cfg.groqKey, this.cfg.src,
          () => this.entries.slice(-3).map((e) => e.original),
          (text) => this.onFinalText(text + " "),
          (msg) => this.ui.onError(msg));
        this.startAudio();
        this.timer = setInterval(() => this.tick(), 250);
        this.ui.onStatus("받아쓰는 중", "rec");
        return;
      }

      await new Promise((resolve, reject) => {
        const ws = eng === "deepgram"
          ? new WebSocket(deepgramUrl(this.cfg.src), ["token", this.cfg.deepgramKey])
          : new WebSocket(SONIOX_URL, ["soniox-api-key", this.cfg.sonioxKey]);
        ws.binaryType = "arraybuffer";
        this.ws = ws;
        ws.onopen = () => {
          if (eng === "soniox") {
            // API 키는 연결 프로토콜로 보내므로 설정 메시지에는 넣지 않습니다
            ws.send(JSON.stringify({
              model: SONIOX_MODEL, audio_format: "pcm_s16le", sample_rate: SR, num_channels: 1,
              language_hints: languageHints(this.cfg.src), enable_endpoint_detection: true,
            }));
          }
          this.startAudio();
          this.timer = setInterval(() => this.tick(), 250);
          this.ui.onStatus("받아쓰는 중", "rec");
          resolve();
        };
        ws.onerror = () => reject(new Error(`${STT_ENGINES[eng].split(" (")[0]}에 연결하지 못했습니다. 인터넷 연결과 키를 확인하세요.`));
        ws.onmessage = (ev) => this.onMessage(ev);
        ws.onclose = () => { this.ws = null; if (this.finished) this.finished(); };
      });
    }

    onMessage(ev) {
      if (typeof ev.data !== "string") return;
      let data;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
      if (this.engine === "deepgram") {
        if (data.type === "Error" || data.err_code) {
          this.ui.onError("Deepgram 오류: " + (data.description || data.err_msg || data.err_code || ""));
          return;
        }
        const r = parseDeepgramMessage(data);
        if (!r) return;
        if (r.isFinal && r.text) this.onFinalText(r.text);
        this.ui.onInterim(r.isFinal ? this.pending : (this.pending && r.text ? `${this.pending} ${r.text}` : (r.text || this.pending)));
        return;
      }
      if (data.error_code) {
        this.ui.onError(`Soniox 오류 (${data.error_code}): ${data.error_message || ""}`);
        if (data.error_code === 402) this.ui.onError("Soniox 잔액이 없습니다. Soniox 계정에 충전하세요.");
        return;
      }
      const { finals, interim } = parseSonioxTokens(data);
      if (finals) this.onFinalText(finals);
      this.ui.onInterim(this.pending && interim ? `${this.pending} ${interim}` : (interim || this.pending));
      if (data.finished && this.finished) this.finished();
    }

    onFinalText(text) {
      const combined = this.pending ? `${this.pending} ${text}` : text;
      let { completed, remainder } = splitSentences(combined);
      this.pending = remainder;
      this.pendingSince = Date.now();
      if (!completed.length && this.pending.length >= MAX_PENDING_TEXT_LEN) {
        completed = [this.pending];
        this.pending = "";
      }
      completed.forEach((s) => this.emit(s));
      this.ui.onInterim(this.pending);
    }

    flushPending(force) {
      if (!this.pending.trim()) return;
      const waitMs = this.engine === "groq" ? GROQ_PAUSE_FLUSH_MS : PENDING_FLUSH_MS;
      if (!force && Date.now() - this.pendingSince < waitMs) return;
      const sentence = this.pending.trim();
      this.pending = "";
      this.emit(sentence);
      this.ui.onInterim("");
    }

    emit(sentence) {
      const entry = {
        id: this.entries.length + 1,
        time: new Date().toLocaleTimeString("ko-KR", { hour12: false }),
        original: sentence,
        translation: "",
      };
      this.entries.push(entry);
      this.ui.onFinal(entry, this.translating);
      if (this.translating) this.enqueueTranslation(entry);
      if (!this.summaryBlock.length) this.summaryStarted = Date.now();
      this.summaryBlock.push({ time: entry.time, text: sentence });
      if (this.summaryBlock.length >= SUMMARY_BLOCK_SENTENCES) this.flushSummary(false);
    }

    enqueueTranslation(entry) {
      const context = this.entries.slice(-4, -1).map((e) => e.original);
      entry.trPending = true;
      this.trChain = this.trChain.then(async () => {
        try {
          const text = await callLLM(this.cfg.provider, this.cfg.model, this.cfg.llmKey,
            translationPrompt(entry.original, this.cfg.target, context));
          entry.translation = text || "";
          this.ui.onTranslation(entry.id, entry.translation);
        } catch (e) {
          this.ui.onTranslation(entry.id, "");
          this.ui.onError("번역 오류: " + e.message);
        } finally {
          entry.trPending = false;
        }
      });
    }

    // 녹음 중 번역 켜기/끄기. 켜면 번역이 없는 앞 문장도 번역합니다. 키가 없으면 false.
    setTranslate(on) {
      if (on && !this.cfg.llmKey) return false;
      this.cfg.translate = !!on;
      if (this.translating) {
        this.entries.forEach((e) => {
          if (!e.translation && !e.trPending) this.enqueueTranslation(e);
        });
      }
      return true;
    }

    flushSummary(force) {
      if (!this.summaryBlock.length) return;
      const due = force || this.summaryBlock.length >= SUMMARY_BLOCK_SENTENCES ||
        Date.now() - this.summaryStarted >= SUMMARY_BLOCK_MS;
      if (!due) return;
      const block = this.summaryBlock;
      this.summaryBlock = [];
      const range = `${block[0].time} ~ ${block[block.length - 1].time}`;
      this.sumChain = this.sumChain.then(async () => {
        let text;
        try {
          text = await callLLM(this.cfg.provider, this.cfg.summaryModel || this.cfg.model, this.cfg.llmKey,
            summaryPrompt(block, this.cfg.minutesLang));
        } catch (e) {
          text = `(요약 오류: ${e.message})`;
        }
        const entry = { range, text };
        this.summaries.push(entry);
        this.ui.onSummary(entry);
      });
    }

    tick() {
      this.flushPending(false);
      this.flushSummary(false);
    }

    startAudio() {
      this.ctx = new (root.AudioContext || root.webkitAudioContext)();
      const ratio = this.ctx.sampleRate / SR;
      this.src = this.ctx.createMediaStreamSource(this.stream);
      this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
      this.proc.onaudioprocess = (e) => {
        const x = e.inputBuffer.getChannelData(0);
        const outLen = Math.floor(x.length / ratio);
        const out = new Int16Array(outLen);
        for (let i = 0; i < outLen; i++) {
          const a = Math.floor(i * ratio);
          const b = Math.max(a + 1, Math.floor((i + 1) * ratio));
          let s = 0, n = 0;
          for (let j = a; j < b && j < x.length; j++) { s += x[j]; n++; }
          let v = n ? s / n : 0;
          v = Math.max(-1, Math.min(1, v));
          out[i] = v < 0 ? v * 32768 : v * 32767;
        }
        maskIfMuted(out, this.muted);
        this.recParts.push(out);
        this.pcm.push(out);
        this.pcmLen += outLen;
        while (this.pcmLen >= CHUNK) this.sendChunk(this.takePcm(CHUNK));
      };
      this.src.connect(this.proc);
      this.proc.connect(this.ctx.destination);
    }

    takePcm(n) {
      const chunk = new Int16Array(n);
      let off = 0;
      while (off < n) {
        const p = this.pcm[0];
        const take = Math.min(p.length, n - off);
        chunk.set(p.subarray(0, take), off);
        off += take;
        if (take === p.length) this.pcm.shift(); else this.pcm[0] = p.subarray(take);
      }
      this.pcmLen -= n;
      return chunk;
    }

    sendChunk(chunk) {
      if (!chunk.length) return;
      if (this.groq) { this.groq.sendAudio(chunk); return; }
      if (this.ws && this.ws.readyState === 1) this.ws.send(chunk.buffer);
    }

    releaseAudio() {
      if (this.proc) { this.proc.onaudioprocess = null; try { this.proc.disconnect(); } catch (e) {} }
      if (this.src) { try { this.src.disconnect(); } catch (e) {} }
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      if (this.ctx) { try { this.ctx.close(); } catch (e) {} }
      this.proc = this.src = this.stream = this.ctx = null;
    }

    // 멈춤: 남은 소리와 글자를 모두 받은 뒤 정리합니다
    async stop() {
      if (this.stopping) return;
      this.stopping = true;
      this.releaseAudio();
      if (this.pcmLen > 0) this.sendChunk(this.takePcm(this.pcmLen));
      clearInterval(this.timer);
      if (this.groq) {
        // 남은 구간을 모두 전사한 뒤 끝냅니다
        await this.groq.finish();
        this.groq = null;
      } else {
        const closed = new Promise((resolve) => { this.finished = resolve; });
        if (this.ws && this.ws.readyState === 1) {
          // Soniox: 빈 문자열이 '소리 끝'  /  Deepgram: CloseStream 메시지
          this.ws.send(this.engine === "deepgram" ? JSON.stringify({ type: "CloseStream" }) : "");
          await Promise.race([closed, new Promise((r) => setTimeout(r, 10000))]);
        }
        if (this.ws) { try { this.ws.close(); } catch (e) {} this.ws = null; }
      }
      this.flushPending(true);
      this.flushSummary(true);
      await this.trChain;
      await this.sumChain;
      return {
        entries: this.entries,
        summaries: this.summaries,
        startedAt: this.startedAt.toLocaleString("ko-KR"),
        wav: encodeWav(this.recParts, SR),
      };
    }
  }

  const api = {
    SONIOX_URL, PROVIDERS, TARGET_LANGS, NO_TRANSLATE, SRC_LANGS,
    splitSentences, languageHints, translationPrompt, summaryPrompt, minutesPrompt,
    splitTranscript, parseSonioxTokens, encodeWav, buildMarkdown, callLLM, buildMinutes, LiveSession,
    STT_ENGINES, deepgramUrl, parseDeepgramMessage, WhisperSegmenter, GroqWhisperEngine, rmsOf, maskIfMuted,
    parseRecordMd,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.LiveNote = api;
})(typeof window !== "undefined" ? window : globalThis);
