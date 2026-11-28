const $ = (id) => document.getElementById(id);
const presenter = document.querySelector("sv-presenter");
let config;
let ready = false;
let started = false;
let speaker = "me"; // me = 本人（日本語） / judge = 審査員（英語）

const jsonPost = (path, data) =>
  fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
async function post(path, data) {
  const r = await jsonPost(path, data);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const status = (t) => { $("status").textContent = t; };
function say(role, label, text) {
  const li = document.createElement("li");
  const b = document.createElement("b");
  li.className = role;
  b.textContent = label;
  li.append(b, text);
  $("log").append(li);
  $("log").scrollTop = $("log").scrollHeight;
}
/** 舞台の下の字幕。上の段＝元の言葉、下の段＝訳。 */
function caption(source, target, kind) {
  $("cap-source").textContent = source;
  $("cap-target").textContent = target;
  $("caption").className = kind;
  $("caption").hidden = !(source || target);
}
function showFacts(facts) {
  $("facts").replaceChildren(
    ...facts.map((f) => {
      const li = document.createElement("li");
      const b = document.createElement("button");
      li.textContent = f.text;
      b.type = "button";
      b.textContent = "Forget";
      b.onclick = async () => showFacts((await post("/api/forget", { id: f.id })).facts);
      li.append(b);
      return li;
    }),
  );
}
function setSpeaker(s) {
  speaker = s;
  for (const b of document.querySelectorAll("[data-speaker]"))
    b.classList.toggle("on", b.dataset.speaker === s);
  $("text").placeholder = s === "me" ? "日本語で入力" : "Judge's question in English";
}

/** 用意した音（public でなく pet/ に置いた mp3）を取ってくる。なければ null。 */
async function clip(url) {
  try {
    const r = await fetch(url);
    return r.ok ? await r.arrayBuffer() : null;
  } catch {
    return null;
  }
}
/** 声を先に取っておく。ElevenLabs が使えなければ null（Perxona の声で読む）。 */
async function voice(text) {
  if (!text || !config.elevenlabs) return null;
  try {
    const r = await jsonPost("/api/tts", { text });
    if (!r.ok) throw new Error(`voice HTTP ${r.status}`);
    return await r.arrayBuffer();
  } catch (e) {
    console.error(e);
    return null;
  }
}
/**
 * 1行ずつ、別の発話として順番にしゃべる（日本語と英語を混ぜない）。
 * 声は全部の行を同時に頼み、最初の行の声が届いた時点で話し始める（長い英語の声を待たない）。
 */
async function speakLines(lines, tone) {
  const my = turn;
  // 行は文字だけ（声はその場で作る）か、{ text, audio }（用意した音を鳴らす。犬の声など）
  const audio = lines.map((l) => (typeof l === "string" ? voice(l) : clip(l.audio)));
  // presentWithAudio は話し始めた時に返る（手振り決めに 2〜3 秒）。前の行を待ってから次を渡すと、
  // 短い日本語の後に無音ができて表情も戻る（11-27 実測）。声が届いた行から順に、待たずに全部渡す。
  const queued = [];
  let blocked = false; // 声のない行があったら、その後ろは先に渡さない（声のある後ろの行が先に鳴るのを防ぐ）
  for (const [i, line] of lines.entries()) {
    const text = typeof line === "string" ? line : line?.text;
    if (!text) continue;
    const buf = await audio[i];
    if (my !== turn) return; // 待っている間に Stop・次の発言があった
    if (!buf) blocked = true;
    // 渡した音は使い切られることがあるので、写しを渡して元は予備に残す
    queued.push([text, buf, buf && !blocked ? presenter.presentWithAudio(buf.slice(0), text, tone) : null]);
    waiting++;
  }
  let used = [];
  let oneByOne = false;
  for (const [i, [text, buf, pending]] of queued.entries()) {
    let result = oneByOne ? null : await pending;
    waiting = Math.max(0, waiting - 1);
    if (my !== turn) return;
    if (!result?.success && !oneByOne && i < queued.length - 1) {
      // ここから1行ずつ話す。後ろの行をもう渡してある時だけ、全部取り消す（この行だけやり直すと順番が逆になる）。
      // 渡していない時は取り消さない（話している途中の前の行まで切れてしまう）
      oneByOne = true;
      if (queued.slice(i + 1).some((q) => q[2])) presenter.interruptPresentation();
    }
    // 取り消した後ろの行は、順番に渡し直す
    if (oneByOne && !result && buf) result = await presenter.presentWithAudio(buf.slice(0), text, tone);
    if (my !== turn) return; // 待つ間に Stop されたら、やり直しの声も出さない
    const eleven = Boolean(result?.success);
    if (!eleven) result = await presenter.present(text, tone);
    if (my !== turn) return;
    if (result?.success) used.push(eleven ? "ElevenLabs" : "Perxona");
    else {
      console.error("speak failed", result?.code, result?.message);
      // アバターが話せない時（クレジット切れなど）。口は動かないが、声だけは出す
      used.push(buf && (await playPlain(buf, my)) ? "audio only" : `failed ${result?.code}`);
    }
  }
  status(`voice: ${used.join(" / ")}`);
}
let audioCtx, plain;
async function playPlain(buf, my) {
  try {
    const src = audioCtx.createBufferSource();
    src.buffer = await audioCtx.decodeAudioData(buf);
    if (my !== turn) return false;
    src.connect(audioCtx.destination);
    plain = src;
    await new Promise((ok) => {
      src.onended = ok;
      src.start();
    });
    return true;
  } catch (e) {
    console.error("plain audio failed", e);
    return false;
  }
}
/** Perxona は 1 回 2048 文字まで。長い時は切り捨てず、文の切れ目で分けて順に話す。 */
function pieces(text, max = 1400) {
  if (!text || text.length <= max) return [text];
  const out = [];
  let cur = "";
  // 文の切れ目で分ける。後読み (?<=…) は古い Safari（16.4 より前）で読み込みごと止まるので使わない
  const cut = text.replace(/([.!?])\s+/g, "$1\u0000").replace(/([。！？])/g, "$1\u0000");
  for (const s of cut.split("\u0000")) {
    if (cur && cur.length + s.length + 1 > max) {
      out.push(cur);
      cur = "";
    }
    cur = cur ? `${cur}${/[。！？]$/.test(cur) ? "" : " "}${s}` : s;
  }
  if (cur) out.push(cur);
  return out.flatMap((p) => (p.length > max ? p.match(new RegExp(`[\\s\\S]{1,${max}}`, "g")) : [p]));
}
/** 今しゃべっている声と、待っている返事の読み上げを止める。 */
let turn = 0;
function hush() {
  turn++;
  waiting = 0;
  try {
    plain?.stop();
  } catch { /* もう止まっている */ }
  presenter.interruptPresentation();
  clearFace();
}
/** 返事を待っている間にマイクで話したら、空くのを待ってから送る。 */
/** Stop や別の発言があったら false（送らない）。前の返事が長引いても、空くまで待つ。 */
async function whenFree(my) {
  while ($("send").disabled) {
    if (my !== turn) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return my === turn;
}

/** 返事の気持ちを、マスコットの表情（happy / sad / surprised）に写す。 */
const FACE = {
  joy: "happy", excitement: "happy", admiration: "happy", gratitude: "happy", caring: "happy",
  sadness: "sad", disappointment: "sad", embarrassment: "sad", confusion: "sad", annoyance: "sad",
  surprise: "surprised", realization: "surprised", curiosity: "surprised",
};
const STRENGTH = { low: 0.35, neutral: 0.6, high: 0.9 };
function setFace(emotion, intensity) {
  if (typeof presenter.setExpressionWeight !== "function") return;
  const name = FACE[emotion];
  const w = (STRENGTH[intensity] ?? 0.6) * (emotion === "caring" ? 0.6 : 1);
  // どれか 1 つでも 0 より大きいと顔は手動になる。全部 0 に戻せばアニメに戻る
  for (const n of ["happy", "sad", "surprised"]) presenter.setExpressionWeight(n, n === name ? w : 0);
}
const clearFace = () => setFace(null);
// 日本語と英語の間にも一瞬「全部終わった」が来るので、まだ話し始めていない行があれば表情を残す
let waiting = 0;
presenter.addEventListener("ALL_PERFORMANCE_FINISHED", () => {
  if (!waiting) clearFace();
});

presenter.addEventListener("PRESENTER_STATUS", (e) => {
  const s = e.detail?.status;
  if (s === "Ready") {
    ready = true;
    // 背の低いマスコットは、人の顔の高さに合わせた既定のカメラだと頭の上しか映らない
    if (config?.camera) {
      presenter.updateCameraAngle?.(config.camera.angle);
      if (config.camera.offsets) presenter.updateCameraFOV?.(config.camera.offsets);
    }
    $("start").disabled = false;
    $("start").textContent = "Start";
    status("");
  }
  if (s === "Failed") {
    $("start").textContent = "Reload to retry";
    status(e.detail.message || "avatar failed");
  }
});

$("start").onclick = async () => {
  if (!ready || started) return;
  started = true;
  $("start").hidden = true;
  try {
    audioCtx ??= new AudioContext(); // 予備の再生用。これもボタンを押した瞬間に作る
    await presenter.resumeAudioPlayback(); // 音はボタンを押した瞬間にしか許可されない
  } catch (err) {
    // 音の準備に失敗したら、もう一度 Start を押せるように戻す
    started = false;
    $("start").hidden = false;
    status(`start failed: ${err.message}`);
    return;
  }
  status("");
  for (const id of ["text", "send"]) $(id).disabled = false;
  $("text").focus();
  if (config.greeting) {
    say("assistant", "EN", config.greeting);
    await speakLines([config.greeting], { emotion: "joy", intensity: "neutral" });
  }
};

$("form").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("text").value.trim();
  if (!text || $("send").disabled) return;
  const who = speaker;
  hush();
  const my = turn;
  $("text").value = "";
  $("send").disabled = true;
  if (who === "me") {
    say("user", "私", text);
    caption(text, "", "me");
  } else {
    say("judge", "Judge", text);
    caption(text, "", "judge");
  }
  presenter.setThinking(true);
  try {
    const out = await post("/api/chat", { text, speaker: who });
    presenter.setThinking(false);
    showFacts(out.facts);
    if (who === "judge") {
      say("judge-ja", "訳", out.ja);
      caption(text, out.ja, "judge");
      return; // 審査員の質問は声にしない。本人が読んで日本語で答える
    }
    if (out.ja) say("assistant", "相棒→私", out.ja);
    if (out.en) say("assistant en", "相棒→EN", out.en);
    if (out.en) caption(text, out.en, "me");
    if (my !== turn) return; // 返事を待つ間に Stop が押された。文字だけ残して黙る
    setFace(out.emotion, out.intensity);
    await speakLines([...pieces(out.ja), ...pieces(out.en)], { emotion: out.emotion, intensity: out.intensity });
  } catch (err) {
    say("error", "!", err.message);
    if (!$("text").value) $("text").value = text; // 打ち直させない
    // 頭が止まっても黙り込まない。本人の発言の時だけ、決まった一言で謝る
    const sorry = config.apology;
    if (who === "me" && sorry && my === turn) {
      setFace("embarrassment", "neutral");
      await speakLines([sorry.ja, sorry.en], { emotion: "embarrassment", intensity: "neutral" });
    }
  } finally {
    presenter.setThinking(false);
    $("send").disabled = false;
    $("text").focus();
  }
};
// 台本：用意した行をボタン 1 つで送る（マイクが拾わない時・練習用）
let nextLine = 0;
function sendLine(i) {
  const line = config.script?.[i];
  if (!line || !started || $("send").disabled) return;
  if (line.who === "pet") return playPet(line, i);
  if (line.who === "stats") return playStats(i);
  setSpeaker(line.who);
  $("text").value = line.text;
  nextLine = i + 1;
  markScript();
  $("form").requestSubmit();
}
/** 再生回数を読みやすく。切り捨てて「以上」と言う（四捨五入で多く言わない）。 */
const down = (n, unit) => Math.floor((n / unit) * 10) / 10;
const enViews = (n) => (n >= 1e9 ? `more than ${down(n, 1e9)} billion` : n >= 1e6 ? `more than ${down(n, 1e6)} million` : n.toLocaleString("en-US"));
const jaViews = (n) => (n >= 1e8 ? `${down(n, 1e8)}億回以上` : n >= 1e4 ? `${Math.floor(n / 1e4)}万回以上` : `${n.toLocaleString("ja-JP")}回`);
/** 台本の「ペット動画の人気」：YouTube が返した数をそのまま言う。頭（AI）には数字を作らせない。 */
async function playStats(i) {
  hush();
  $("send").disabled = true;
  nextLine = i + 1;
  markScript();
  try {
    const r = await fetch("/api/pets");
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    // YouTube の件数は「およそ」で、100 万で頭打ちになる
    const many = d.results >= 1e6;
    const ja = `YouTube でペットの動画を調べたら、${many ? "100万件以上" : `約${d.results.toLocaleString("ja-JP")}件`}あって、いちばん見られている${d.top}本だけで${jaViews(d.topViews)}も再生されてたよ。`;
    const en = `Pet videos are huge. YouTube shows ${many ? "at least a million" : `about ${d.results.toLocaleString("en-US")}`} results for pet videos, and the ${d.top} most-viewed alone have ${enViews(d.topViews)} views.`;
    say("assistant", "相棒→私", ja);
    say("assistant en", "相棒→EN", en);
    caption("", en, "me");
    await speakLines([ja, en], { emotion: "excitement", intensity: "neutral" });
  } catch (err) {
    say("error", "!", `YouTube: ${err.message}`);
  } finally {
    $("send").disabled = false;
  }
}
/** 台本の「犬の声」：頭脳を通さず、用意した行と音を順に話す。 */
async function playPet(line, i) {
  hush();
  $("send").disabled = true;
  nextLine = i + 1;
  markScript();
  try {
    for (const l of line.lines) say("assistant", l.audio ? "🐶" : "相棒", l.text);
    const last = line.lines.at(-1);
    caption(line.lines[0]?.text ?? "", last?.text ?? "", "me");
    await speakLines(line.lines, { emotion: "joy", intensity: "neutral" });
  } finally {
    $("send").disabled = false;
  }
}
function markScript() {
  for (const [i, li] of [...$("script").children].entries()) li.classList.toggle("next", i === nextLine);
}
function showScript() {
  const lines = config.script ?? [];
  $("script-box").hidden = !lines.length;
  $("script").replaceChildren(
    ...lines.map((l, i) => {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      const who = l.who === "pet" ? "🐶" : l.who === "stats" ? "📈" : l.who === "me" ? "私" : "Judge";
      b.textContent = `${who}${l.draft ? "（仮）" : ""}：${l.text ?? l.label}`;
      b.onclick = () => sendLine(i);
      li.append(b);
      return li;
    }),
  );
  markScript();
}
$("next-line").onclick = () => sendLine(nextLine);

for (const b of document.querySelectorAll("[data-speaker]"))
  b.addEventListener("click", () => setSpeaker(b.dataset.speaker));
$("stop").onclick = hush;
$("reset").onclick = async () => {
  showFacts((await post("/api/reset", {})).facts);
  $("log").replaceChildren();
  caption("", "", "");
};

// マイク：押した方の言葉で聞く。もう一度押すか、話し終わると送る。
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SR) {
  let rec;
  for (const b of document.querySelectorAll(".mic")) {
    b.hidden = false;
    b.onclick = () => {
      if (rec) return rec.stop();
      if (!started) return;
      setSpeaker(b.dataset.who);
      hush();
      const my = turn; // 録音中に Stop されたら、話した言葉は送らない
      rec = new SR();
      rec.lang = b.dataset.lang;
      rec.interimResults = true;
      presenter.setListening?.(true);
      b.classList.add("listening");
      // 送るのは今回聞き取った言葉だけ。入力欄に前から残っていた文字は送らない
      let heard = "", failed = false;
      rec.onresult = (ev) => {
        heard = Array.from(ev.results, (r) => r[0].transcript).join("");
        $("text").value = heard;
      };
      rec.onerror = (ev) => {
        failed = true;
        status(
          ev.error === "not-allowed"
            ? "mic: not-allowed（Chrome のアドレス欄の左と、Mac はシステム設定 → プライバシーとセキュリティ → マイク）"
            : `mic: ${ev.error}`,
        );
      };
      rec.onend = () => {
        rec = null;
        presenter.setListening?.(false);
        b.classList.remove("listening");
        // 話し終えた時の言葉と話し手を覚えておき、空いたらそのまま送る（待つ間に画面が変わっても）
        const said = heard.trim(), who = b.dataset.who;
        if (failed || !said) return;
        whenFree(my).then((go) => {
          if (!go) return;
          setSpeaker(who);
          $("text").value = said;
          $("form").requestSubmit();
        });
      };
      try {
        rec.start();
      } catch (err) {
        rec = null;
        presenter.setListening?.(false);
        b.classList.remove("listening");
        status(`mic: ${err.message}`);
      }
    };
  }
}

try {
  setSpeaker("me");
  config = await (await fetch("/api/config")).json();
  $("name").textContent = config.name;
  showScript();
  status("loading avatar");
  showFacts((await (await fetch("/api/memory")).json()).facts);
  await new Promise((ok, ng) => {
    const s = document.createElement("script");
    s.type = "module";
    s.src = config.presenterUrl;
    s.onload = ok;
    s.onerror = () => ng(new Error("avatar engine did not load"));
    document.head.append(s);
  });
  // script の読み込み完了と、部品が使えるようになる瞬間はずれることがある
  await customElements.whenDefined("sv-presenter");
  for (let i = 0; typeof presenter.initializeWithConnectKey !== "function"; i++) {
    if (i > 100) throw new Error("avatar engine is not ready");
    await new Promise((r) => setTimeout(r, 100));
  }
  await presenter.initializeWithConnectKey(config.connectKey, {
    avatarId: config.avatarId,
    sceneId: config.sceneId,
    voiceId: config.voiceId,
  });
} catch (err) {
  status(err.message);
  $("start").textContent = "Reload to retry";
}
