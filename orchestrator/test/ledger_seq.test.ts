import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import "../src/finance/register.ts"; // 测试文件也是入口:插件要先注册
import { replayTrades, tradeOf } from "../src/finance/holdings.ts";
import { isLate, itemsByDate } from "../src/finance/shortline/verification.ts";
import { LedgerError, editedSinceCreated, insertRecords, listRecords, removeRecord, replaceRecords, upsertRecord, type LedgerRecord } from "../src/ledger.ts";

/**
 * 台账时间照实记,先后和「新增之后改没改过」看序号(PR #26 讨论里的三种情况)。
 * 时钟一律固定:不靠机器快慢碰运气。
 */
const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "vra-ledger-seq-"));
const ms = (iso: string) => Date.parse(iso);

test("🔴 09:14:59.999 整组保存好几条:修改时间照实记,不会被往后推过 09:15 判成事后", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: ms("2026-10-09T09:14:59.999+08:00") });
  const root = tmpRoot();
  const cond = (metric: string, direction: string) => ({ date: "2026-10-08", metric, direction });
  const first = replaceRecords(root, "verification", (r) => r.date === "2026-10-08", [cond("limit_up_count", "up")]).saved[0]!;
  // 同一毫秒里:改第一条、再加两条
  const out = replaceRecords(root, "verification", (r) => r.date === "2026-10-08", [
    { ...first, direction: "down" }, cond("broken_rate", "up"), cond("highest_board", "flat"),
  ]);
  assert.equal(out.saved.length, 3);
  for (const r of out.saved) {
    assert.equal(r.updated_at, "2026-10-09T09:14:59.999+08:00", `${String(r.metric)} 的修改时间要照实记`);
  }
  const items = itemsByDate(listRecords(root, "verification")).byDate.get("2026-10-08")!;
  assert.equal(items.length, 3);
  assert.ok(items.every((it) => !isLate(it, "2026-10-09")), "09:15 之前存的都不算事后");
  // 同一时刻存的几条,先后还在:看序号
  const seqs = out.saved.map((r) => r.updated_seq as number);
  assert.ok(seqs[0]! < seqs[1]! && seqs[1]! < seqs[2]!, `按传入顺序递增:${seqs.join(",")}`);
});

test("🔴 时钟回拨后连改两次:修改时间又等于录入时间,也认得出改过(旧版导入的写下时间不再算数)", (t) => {
  const T = ms("2026-09-09T20:00:00.000+08:00");
  t.mock.timers.enable({ apis: ["Date"], now: T });
  const root = tmpRoot();
  const [imported] = insertRecords(root, "verification", [{
    date: "2026-09-07", metric: "highest_board", direction: "up", migrated_from: "va:verify:1", written_at: "2026-09-07T21:00:00.000+08:00",
  }]);
  assert.equal(editedSinceCreated(imported!), false);
  assert.equal(itemsByDate([imported!]).byDate.get("2026-09-07")![0]!.written_at, "2026-09-07T21:00:00.000+08:00", "导入后没改过:按旧版写下的时间");

  t.mock.timers.setTime(T + 1000);
  upsertRecord(root, "verification", { ...imported!, reason: "改一次" });
  t.mock.timers.setTime(T); // 系统时间被调回去
  upsertRecord(root, "verification", { ...imported!, reason: "改两次" });
  const last = upsertRecord(root, "verification", { ...imported!, reason: "改三次" });
  assert.equal(last.updated_at, last.created_at, "时间照实记:回拨后修改时间又等于录入时间");
  assert.equal(editedSinceCreated(last), true, "序号认得出改过");
  assert.equal(itemsByDate([last]).byDate.get("2026-09-07")![0]!.written_at, undefined, "改过的按改的那一刻算,旧版时间不再算数");
});

test("🔴 同一毫秒里录入、马上又改:也认得出改过", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: ms("2026-09-09T20:00:00.000+08:00") });
  const root = tmpRoot();
  const [a] = insertRecords(root, "verification", [{ date: "2026-09-07", metric: "highest_board", direction: "up", migrated_from: "va:verify:1", written_at: "2026-09-07T21:00:00.000+08:00" }]);
  const b = upsertRecord(root, "verification", { ...a!, reason: "改了" });
  assert.equal(b.updated_at, a!.created_at);
  assert.equal(editedSinceCreated(b), true);
  assert.equal(itemsByDate([b]).byDate.get("2026-09-07")![0]!.written_at, undefined);
});

test("🔴 一次录入一千多条之后马上再记一笔:后记的排在后面,重放不会把卖出排到买入前面", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: ms("2026-03-02T20:00:00.000+08:00") });
  const root = tmpRoot();
  const day = "2026-03-02";
  const buys = Array.from({ length: 1003 }, (_, i) => ({ symbol: "600519", type: "buy", date: day, shares: 100, price: 10 + i / 1000, note: `第 ${i + 1} 笔` }));
  const added = insertRecords(root, "trade", buys);
  assert.ok(added.every((r) => r.created_at === added[0]!.created_at), "同一批的录入时间照实记,是同一个时刻");
  // 同一毫秒里接着记一笔卖出,卖光整批
  const sell = upsertRecord(root, "trade", { symbol: "600519", type: "sell", date: day, shares: 100 * 1003, price: 11 });
  assert.equal(sell.created_at, added[0]!.created_at);
  const trades = listRecords(root, "trade").map(tradeOf);
  const out = replayTrades(trades, "fifo");
  assert.deepEqual(out.issues, [], "卖出排在整批买入之后,不会卖超");
  assert.equal(out.holdings.length, 0, "全部卖光");
  // 打乱读出来的顺序也一样:先后来自记录本身(序号),不靠文件里的位置
  const shuffled = [...trades].reverse();
  assert.deepEqual(replayTrades(shuffled, "fifo").issues, []);
});

test("序号:每份台账一个计数器,新增和修改都取下一个号;created_seq 改了不变", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: ms("2026-09-09T20:00:00.000+08:00") });
  const root = tmpRoot();
  const a = upsertRecord(root, "position", { symbol: "300308", shares: 1, cost: 1 });
  const [b, c] = insertRecords(root, "position", [{ symbol: "300308", shares: 2, cost: 1 }, { symbol: "300308", shares: 3, cost: 1 }]);
  const a2 = upsertRecord(root, "position", { ...a, shares: 5 });
  assert.deepEqual([a.created_seq, a.updated_seq, b!.created_seq, c!.created_seq, a2.created_seq, a2.updated_seq], [1, 1, 2, 3, 1, 4]);
  // 接着现存记录里最大的号往后数:删掉号最大的那条再写,号可以重用,但不会和还在的撞
  assert.equal(removeRecord(root, "position", a.id), true);
  const d = upsertRecord(root, "position", { symbol: "300308", shares: 4, cost: 1 });
  assert.equal(d.created_seq, 4);
  const left = listRecords(root, "position").map((r) => r.updated_seq);
  assert.deepEqual(left, [2, 3, 4]);
  // 另一种记录有自己的计数器
  assert.equal(upsertRecord(root, "watch", { symbol: "300308" }).created_seq, 1);
});

test("客户端塞序号无效:由 Core 定;正文没变的整组替换连序号都不动", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: ms("2026-09-09T20:00:00.000+08:00") });
  const root = tmpRoot();
  const a = upsertRecord(root, "position", { symbol: "300308", shares: 1, cost: 1, created_seq: 999, updated_seq: 999 });
  assert.deepEqual([a.created_seq, a.updated_seq], [1, 1]);
  const [x] = insertRecords(root, "position", [{ symbol: "300308", shares: 2, cost: 1, created_seq: 0 }]);
  assert.equal(x!.created_seq, 2);
  const b = upsertRecord(root, "position", { ...a, created_seq: 7, shares: 9 });
  assert.deepEqual([b.created_seq, b.updated_seq], [1, 3]);
  const same = replaceRecords(root, "position", () => true, [b, x!]);
  assert.deepEqual(same.saved, []);
  assert.deepEqual(same.records, [b, x]);
});

test("老记录(没有序号)照常读、照旧规则判;改一次之后算改过,录入先后仍按老的时间", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: ms("2026-12-26T20:00:00.000+08:00") });
  const root = tmpRoot();
  const file = path.join(root, "ledger", "verification.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const old: LedgerRecord = {
    id: "verification-old", kind: "verification", created_at: "2026-09-09T20:00:00.000+08:00", updated_at: "2026-09-09T20:00:00.000+08:00",
    date: "2026-09-07", metric: "highest_board", direction: "up", migrated_from: "va:verify:1", written_at: "2026-09-07T21:00:00.000+08:00",
  };
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, kind: "verification", records: [old] }));
  const [r] = listRecords(root, "verification");
  assert.deepEqual(r, old, "读出来原样,不补字段");
  assert.equal(editedSinceCreated(r!), false, "没有序号:照旧看两个时间相不相等");
  assert.equal(editedSinceCreated({ ...r!, updated_at: "2026-09-10T08:00:00.000+08:00" }), true);
  const edited = upsertRecord(root, "verification", { ...r!, reason: "升级后改的" });
  assert.equal(edited.created_seq, undefined, "录入序号不补:它比所有带序号的都早录");
  assert.equal(edited.updated_seq, 1);
  assert.equal(editedSinceCreated(edited), true);
  assert.equal(itemsByDate([edited]).byDate.get("2026-09-07")![0]!.written_at, undefined);
});

test("🔴 文件里的序号不是正整数:当损坏报出来,不猜", () => {
  const root = tmpRoot();
  const file = path.join(root, "ledger", "watch.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const base = { id: "watch-1", kind: "watch", created_at: "2026-09-09T20:00:00.000+08:00", updated_at: "2026-09-09T20:00:00.000+08:00", symbol: "300308" };
  for (const bad of [{ created_seq: "1" }, { created_seq: 0 }, { updated_seq: -1 }, { updated_seq: 1.5 }, { created_seq: 3, updated_seq: 2 }, { created_seq: null }]) {
    fs.writeFileSync(file, JSON.stringify({ schema_version: 1, kind: "watch", records: [{ ...base, ...bad }] }));
    assert.throws(() => listRecords(root, "watch"), (e: unknown) => e instanceof LedgerError && e.code === "corrupt", JSON.stringify(bad));
  }
});
