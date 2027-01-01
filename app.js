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
  const PENDING_FLUSH_MS = 1200;      // 문장 부호 없이 이만큼 멈추면 자막으로 확정
  const MAX_PENDING_TEXT_LEN = 60;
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
  function parseSonioxTokens(data) {
    const tokens = (data.tokens || []).filter((t) => {
      const st = t.translation_status || "none";
      return st === "none" || st === "original";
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

  /* ---------- LLM 호출 ---------- */

  async function callLLM(provider, model, key, prompt, fetchImpl) {
    const doFetch = fetchImpl || root.fetch.bind(root);
    const url = PROVIDERS[provider].url;
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await doFetch(url, {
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
      return String(body.choices?.[0]?.message?.content || "").trim();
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
    }

    get translating() { return !!this.cfg.translate && !!this.cfg.llmKey; }

    async start() {
      if (!this.cfg.sonioxKey) throw new Error("설정에서 Soniox API 키를 입력해 주세요.");
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true },
      });
      this.ui.onStatus("연결 중…", "");
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(SONIOX_URL, ["soniox-api-key", this.cfg.sonioxKey]);
        ws.binaryType = "arraybuffer";
        this.ws = ws;
        ws.onopen = () => {
          // API 키는 연결 프로토콜로 보내므로 설정 메시지에는 넣지 않습니다
          ws.send(JSON.stringify({
            model: SONIOX_MODEL, audio_format: "pcm_s16le", sample_rate: SR, num_channels: 1,
            language_hints: languageHints(this.cfg.src), enable_endpoint_detection: true,
          }));
          this.startAudio();
          this.timer = setInterval(() => this.tick(), 250);
          this.ui.onStatus("받아쓰는 중", "rec");
          resolve();
        };
        ws.onerror = () => reject(new Error("Soniox에 연결하지 못했습니다. 인터넷 연결과 Soniox 키를 확인하세요."));
        ws.onmessage = (ev) => this.onMessage(ev);
        ws.onclose = () => { this.ws = null; if (this.finished) this.finished(); };
      });
    }

    onMessage(ev) {
      if (typeof ev.data !== "string") return;
      let data;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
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
      if (!force && Date.now() - this.pendingSince < PENDING_FLUSH_MS) return;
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
      this.trChain = this.trChain.then(async () => {
        try {
          const text = await callLLM(this.cfg.provider, this.cfg.model, this.cfg.llmKey,
            translationPrompt(entry.original, this.cfg.target, context));
          entry.translation = text || "";
          this.ui.onTranslation(entry.id, entry.translation);
        } catch (e) {
          this.ui.onTranslation(entry.id, "");
          this.ui.onError("번역 오류: " + e.message);
        }
      });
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
      if (this.ws && this.ws.readyState === 1 && chunk.length) this.ws.send(chunk.buffer);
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
      const closed = new Promise((resolve) => { this.finished = resolve; });
      if (this.ws && this.ws.readyState === 1) {
        this.ws.send("");  // 빈 문자열: 소리가 끝났다는 신호
        await Promise.race([closed, new Promise((r) => setTimeout(r, 10000))]);
      }
      if (this.ws) { try { this.ws.close(); } catch (e) {} this.ws = null; }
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
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.LiveNote = api;
})(typeof window !== "undefined" ? window : globalThis);
