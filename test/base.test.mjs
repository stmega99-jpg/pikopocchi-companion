import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createBrain, finish, lastJudgeQuestion, parseReply, systemPrompt } from "../lib/brain.mjs";
import { openMemory } from "../lib/memory.mjs";

const file = () => join(mkdtempSync(join(tmpdir(), "cb-")), "d", "memory.json");
const C = { persona: "p" };

test("本人の発言：日本語と英語を別々に読み、知らない感情は安全な値に直す", () => {
  const r = parseReply('```json\n{"ja":"大丈夫","en":"Hi","emotion":"love","intensity":"high","remember":["a",1,""]}\n```');
  assert.deepEqual(r, { ja: "大丈夫", en: "Hi", emotion: "caring", intensity: "high", remember: ["a"], introduce: false, unanswered: [], explained: false });
});
test("審査員の発言：訳だけを返し、声も記憶も出さない", () => {
  const r = parseReply('{"ja":"これは何ですか","en":"Answer!","remember":["x"]}', "judge");
  assert.equal(r.ja, "これは何ですか");
  assert.equal(r.en, "");
  assert.deepEqual(r.remember, []);
});
test("答えていない部分と自己紹介は、決まった文で英語の後ろに足す", () => {
  const r = finish(parseReply('{"ja":"","en":"Not tested yet.","unanswered":["how accurate it is?"],"introduce":true}'), { intro: "I am a companion." });
  assert.equal(r.en, "Not tested yet. My partner didn't answer this part: how accurate it is. I am a companion.");
  assert.equal("introduce" in r, false);
});
test("壊れた JSON・平文・空の返事は読み上げない", () => {
  assert.throws(() => parseReply('{"ja": "cut o'));
  assert.throws(() => parseReply("Hello there"));
  assert.throws(() => parseReply('{"ja":"","en":""}'));
});
test("記憶は開き直しても残り、重複しない", () => {
  const f = file();
  const m = openMemory(f);
  m.commit("u", "r", ["Likes tea"]);
  m.commit("u", "r", ["likes TEA"]);
  assert.deepEqual(openMemory(f).facts().map((x) => x.text), ["Likes tea"]);
});
test("忘れると会話の履歴からも消える", () => {
  const f = file();
  const m = openMemory(f);
  m.commit("I like tea", "ok", ["Likes tea"]);
  m.forget(m.facts()[0].id);
  assert.deepEqual([openMemory(f).facts(), openMemory(f).turns()], [[], []]);
});
test("壊れた記憶ファイルを黙って上書きしない", () => {
  const f = join(mkdtempSync(join(tmpdir(), "cb-")), "m.json");
  writeFileSync(f, "{broken");
  assert.throws(() => openMemory(f));
});
test("openai: 記憶が指示文に入り、正しい形で送られる", async () => {
  let sent;
  const env = { BRAIN: "openai", BRAIN_BASE_URL: "https://x/v1/", BRAIN_API_KEY: "k", BRAIN_MODEL: "m" };
  const b = createBrain(env, C, async (u, i) => {
    sent = { u, b: JSON.parse(i.body) };
    return Response.json({ choices: [{ message: { content: '{"ja":"うん","en":"ok","emotion":"joy","intensity":"low"}' } }] });
  });
  const r = await b.ask([{ role: "user", text: "[Partner, Japanese] hi" }], ["Likes tea"]);
  assert.equal(sent.u, "https://x/v1/chat/completions");
  assert.match(sent.b.messages[0].content, /Likes tea/);
  assert.match(sent.b.messages[0].content, /HONESTY RULES/);
  assert.equal(r.emotion, "joy");
  await b.ask([{ role: "user", text: "[Judge, English] why" }], [], "judge");
  assert.match(sent.b.messages[0].content, /Do not answer it/);
});
test("perxona: 既存のボットを使い回し、会話の形に変換する", async () => {
  const calls = [];
  const env = { BRAIN: "perxona", PERXONA_API_BASE_URL: "https://p", PERXONA_CONNECT_SECRET_KEY: "s" };
  const b = createBrain(env, C, async (u, i) => {
    calls.push([u, i]);
    return Response.json(
      u.endsWith("size=50")
        ? { items: [{ id: "b1", name: "[app] companion-base", status: "ready" }] }
        : { reply_text: '{"ja":"","en":"yo"}' },
    );
  });
  assert.equal((await b.ask([{ role: "user", text: "hi" }], [])).en, "yo");
  assert.match(calls[1][0], /\/b1\/chat$/);
  assert.equal(JSON.parse(calls[1][1].body).messages[0].parts[0].type, "text");
});
test("直前が審査員の質問の時だけ、その質問を拾う", () => {
  const J = { role: "user", text: "[Judge, English] Why?" }, A = { role: "assistant", text: "x" };
  const M = (t) => ({ role: "user", text: `[Partner, Japanese] ${t}` });
  assert.equal(lastJudgeQuestion([J, A, M("a")]), "Why?");
  assert.equal(lastJudgeQuestion([J, A, M("a"), A, M("b")]), null);
  assert.equal(lastJudgeQuestion([M("a")]), null);
});
test("審査員への答えでは、別の確認の結果で「答えていない部分」を決める", async () => {
  const env = { BRAIN: "openai", BRAIN_BASE_URL: "https://x/v1", BRAIN_API_KEY: "k", BRAIN_MODEL: "m" };
  const b = createBrain(env, { persona: "p", intro: "" }, async (u, i) => {
    const sys = JSON.parse(i.body).messages[0].content;
    const content = sys.startsWith("You check")
      ? '{"unanswered":["how accurate it is"]}'
      : '{"ja":"うん","en":"Not tested yet.","unanswered":[]}';
    return Response.json({ choices: [{ message: { content } }] });
  });
  const turns = [
    { role: "user", text: "[Judge, English] How accurate? Tested?" },
    { role: "assistant", text: "[Shown on screen in Japanese] 訳" },
    { role: "user", text: "[Partner, Japanese] まだ試してない" },
  ];
  const r = await b.ask(turns, [], "me");
  assert.equal(r.en, "Not tested yet. My partner didn't answer this part: how accurate it is.");
});
test("本命のモデルが止まったら、予備のモデルで 1 回だけやり直す", async () => {
  const env = { BRAIN: "openai", BRAIN_BASE_URL: "https://x/v1", BRAIN_API_KEY: "k", BRAIN_MODEL: "big", BRAIN_FALLBACK_MODEL: "small" };
  const used = [];
  const b = createBrain(env, { persona: "p" }, async (u, i) => {
    const model = JSON.parse(i.body).model;
    used.push(model);
    if (model === "big") return Response.json({ error: { message: "rate limit" } }, { status: 429 });
    return Response.json({ choices: [{ message: { content: '{"ja":"うん","en":"ok"}' } }] });
  });
  assert.equal((await b.ask([{ role: "user", text: "[Partner, Japanese] hi" }], [])).en, "ok");
  assert.deepEqual(used, ["big", "small"]);
});
test("会場向けの英語がない時は、答えていない部分も言わない（「ちょっと待って」など）", () => {
  const r = finish(parseReply('{"ja":"うん、待ってるね","en":"","unanswered":["how accurate it is"]}'), { intro: "I am a companion." });
  assert.equal(r.en, "");
});
test("本命が HTTP 200 で壊れた JSON を返しても、予備のモデルでやり直す", async () => {
  const env = { BRAIN: "openai", BRAIN_BASE_URL: "https://x/v1", BRAIN_API_KEY: "k", BRAIN_MODEL: "big", BRAIN_FALLBACK_MODEL: "small" };
  const used = [];
  const b = createBrain(env, { persona: "p" }, async (u, i) => {
    const model = JSON.parse(i.body).model;
    used.push(model);
    const content = model === "big" ? '{"ja": "cut o' : '{"ja":"うん","en":"ok"}';
    return Response.json({ choices: [{ message: { content } }] });
  });
  assert.equal((await b.ask([{ role: "user", text: "[Partner, Japanese] hi" }], [])).en, "ok");
  assert.deepEqual(used, ["big", "small"]);
});
test("「答えていない部分」の確認が返ってこなくても、返事は数秒で返す", async () => {
  const env = { BRAIN: "openai", BRAIN_BASE_URL: "https://x/v1", BRAIN_API_KEY: "k", BRAIN_MODEL: "m" };
  const b = createBrain(env, { persona: "p", intro: "" }, async (u, i) => {
    const sys = JSON.parse(i.body).messages[0].content;
    if (sys.startsWith("You check")) return new Promise(() => {}); // 返ってこない
    return Response.json({ choices: [{ message: { content: '{"ja":"うん","en":"Not tested yet.","unanswered":["how accurate it is"]}' } }] });
  });
  const turns = [
    { role: "user", text: "[Judge, English] How accurate? Tested?" },
    { role: "assistant", text: "[Shown on screen in Japanese] 訳" },
    { role: "user", text: "[Partner, Japanese] まだ試してない" },
  ];
  const t = Date.now();
  const r = await b.ask(turns, [], "me");
  assert.ok(Date.now() - t < 5000);
  assert.equal(r.en, "Not tested yet. My partner didn't answer this part: how accurate it is.");
});
test("「説明して」と任された時は、メモが指示文に入り、メモから話した英語で答えていない部分を確かめる", async () => {
  const env = { BRAIN: "openai", BRAIN_BASE_URL: "https://x/v1", BRAIN_API_KEY: "k", BRAIN_MODEL: "m" };
  const checked = [];
  let main;
  const b = createBrain(env, { persona: "p", intro: "", explain: ["The voice is ElevenLabs."] }, async (u, i) => {
    const sys = JSON.parse(i.body).messages[0].content;
    if (sys.startsWith("You check")) {
      checked.push(sys);
      return Response.json({ choices: [{ message: { content: sys.includes("from notes") ? '{"unanswered":["the cost"]}' : '{"unanswered":["everything"]}' } }] });
    }
    main = sys;
    return Response.json({ choices: [{ message: { content: '{"ja":"うん","en":"The voice is ElevenLabs.","explained":true,"unanswered":[]}' } }] });
  });
  const turns = [
    { role: "user", text: "[Judge, English] What voice do you use, and what does it cost?" },
    { role: "assistant", text: "[Shown on screen in Japanese] 訳" },
    { role: "user", text: "[Partner, Japanese] ぽっちちゃん説明して" },
  ];
  const r = await b.ask(turns, [], "me");
  assert.match(main, /PREPARED NOTES/);
  assert.match(main, /The voice is ElevenLabs/);
  assert.ok(checked.some((c) => c.includes("from notes") && c.includes("The voice is ElevenLabs.")));
  assert.equal(r.en, "The voice is ElevenLabs. I don't have notes on this part: the cost.");
  assert.equal("explained" in r, false);
});
test("メモがない時は、説明の規則を入れない", () => {
  assert.doesNotMatch(systemPrompt({ persona: "p" }, [], "me"), /PREPARED NOTES/);
});
test("設定不足は起動時に止まる", () => {
  assert.throws(() => createBrain({ BRAIN: "openai" }, C));
});

const mismatchEnv = { BRAIN: "openai", BRAIN_BASE_URL: "https://x/v1", BRAIN_API_KEY: "k", BRAIN_MODEL: "m" };
const partnerTurn = (text) => ({ role: "user", text: `[Partner, Japanese] ${text}` });
const judgeTurn = (text) => ({ role: "user", text: `[Judge, English] ${text}` });
const brainResponse = (data) => Response.json({ choices: [{ message: { content: JSON.stringify(data) } }] });
const isMismatchCheck = (body) => body.messages[0].content.startsWith("You detect a conflicting premise");

test("食い違いあり：翻訳と並行し、本人の直近6件だけを根拠に日本語の注意と引用を返す", async () => {
  const quote = "まだ実際のユーザーでは試してないです";
  const question = "So it has already been tested with users?";
  const mismatch = { ja: "審査員は「もうユーザーで試した」と受け取っているかも。さっき「まだ試してない」と言ったよ。", quote };
  const recent = ["見本です", "アプリです", "画面があります", "入力できます", "説明します", quote];
  let checked, release;
  const translationStarted = new Promise((resolve) => { release = resolve; });
  const b = createBrain(mismatchEnv, C, async (u, init) => {
    const body = JSON.parse(init.body);
    if (isMismatchCheck(body)) {
      checked = JSON.parse(body.messages[1].content);
      // 翻訳が始まるまで判定は返さない。直列ならこのテストは失敗する。
      await translationStarted;
      return brainResponse({ mismatch });
    }
    release();
    return brainResponse({ ja: "では、すでにユーザーで試したのですか？", en: "Must not be spoken" });
  });
  const r = await b.ask([
    partnerTurn("古い発言"), ...recent.map(partnerTurn),
    { role: "assistant", text: "[Partner, Japanese] 本人ではない発言" },
    judgeTurn(question),
  ], ["判定には送らない記憶"], "judge");
  assert.deepEqual(checked, { question, partnerStatements: recent });
  assert.deepEqual(r.mismatch, mismatch);
  assert.equal(r.ja, "では、すでにユーザーで試したのですか？");
  assert.equal(r.en, "");
  assert.deepEqual(r.remember, []);
});

test("食い違いなし：注意を付けず、本人のターン・本人の履歴なしでは判定を呼ばない", async () => {
  let checks = 0;
  const b = createBrain(mismatchEnv, C, async (u, init) => {
    if (isMismatchCheck(JSON.parse(init.body))) {
      checks++;
      return brainResponse({ mismatch: null });
    }
    // 翻訳側が勝手に付けた注意も採用しない。
    return brainResponse({ ja: "ユーザーで試しましたか？", en: "Not tested yet.", mismatch: { ja: "不要な注意", quote: "見本" } });
  });
  const r = await b.ask([partnerTurn("まだ試してないです"), judgeTurn("Have you tested it with users?")], [], "judge");
  assert.equal("mismatch" in r, false);
  assert.equal(r.en, "");
  assert.equal(checks, 1);
  assert.equal("mismatch" in await b.ask([partnerTurn("まだ試してないです")], [], "me"), false);
  assert.equal("mismatch" in await b.ask([judgeTurn("Why?")], [], "judge"), false);
  assert.equal(checks, 1);
});

test("判定失敗：通信・JSON・引用の不備や時間切れでも翻訳を返す", async (t) => {
  for (const failure of ["network", "json", "quote", "timeout"]) {
    await t.test(failure, async () => {
      let checkSignal;
      const b = createBrain(mismatchEnv, C, async (u, init) => {
        if (isMismatchCheck(JSON.parse(init.body))) {
          checkSignal = init.signal;
          if (failure === "network") throw new Error("fake network failure");
          if (failure === "json") return Response.json({ choices: [{ message: { content: "{broken" } }] });
          if (failure === "quote") return brainResponse({ mismatch: { ja: "食い違うかも", quote: "本人が言っていない発言" } });
          return new Promise(() => {}); // abort にも応答しない fetch でも上限を守る
        }
        return brainResponse({ ja: "では、すでに試したのですか？" });
      });
      const start = Date.now();
      const r = await b.ask([partnerTurn("まだ試してないです"), judgeTurn("So it has already been tested?")], [], "judge");
      assert.ok(Date.now() - start < 4500);
      assert.equal(r.ja, "では、すでに試したのですか？");
      assert.equal(r.en, "");
      assert.equal("mismatch" in r, false);
      if (failure === "timeout") assert.equal(checkSignal.aborted, true);
    });
  }
});
