// 記憶：事実と直近の会話を data/memory.json に置く。再起動しても残る。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

const MAX_FACTS = 60;
const MAX_TURNS = 20;

export function openMemory(file) {
  let state = { facts: [], turns: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    state = { facts: raw.facts ?? [], turns: raw.turns ?? [] };
  } catch (err) {
    // 読めない記憶を黙って上書きしない
    if (err.code !== "ENOENT")
      throw new Error(`記憶ファイルが読めません: ${file} (${err.message})`);
  }
  const save = () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2));
    renameSync(`${file}.tmp`, file);
  };
  return {
    facts: () => state.facts,
    turns: () => state.turns,
    commit(userText, reply, remember) {
      for (const t of remember) {
        const text = t.trim().slice(0, 200);
        if (!state.facts.some((f) => f.text.toLowerCase() === text.toLowerCase()))
          state.facts.push({ id: randomUUID(), text, at: new Date().toISOString() });
      }
      state.facts = state.facts.slice(-MAX_FACTS);
      state.turns = [
        ...state.turns,
        { role: "user", text: userText },
        { role: "assistant", text: reply },
      ].slice(-MAX_TURNS);
      save();
    },
    forget(id) {
      state.facts = state.facts.filter((f) => f.id !== id);
      state.turns = []; // 会話の履歴からも漏れないようにする
      save();
    },
    reset() {
      state = { facts: [], turns: [] };
      save();
    },
  };
}
