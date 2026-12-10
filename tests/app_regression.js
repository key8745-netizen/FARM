// app/index.html 回歸測試（雲端同步資料、售價通路、季末封存、積熱預估、天氣自動補齊）
//
// 執行（第一次要裝 Playwright，不寫進 package.json）：
//   npm i --no-save playwright && npx playwright install chromium
//   node tests/app_regression.js
//
// 自己開一個本機 static server 服務 app/，略過登入鎖（sessionStorage farm-unlocked），
// 測試資料的日期都以「今天」為基準，哪天跑結果都一樣。
const http = require("http");
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const APP = path.join(__dirname, "..", "app");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };
const server = http.createServer((req, res) => {
  const f = path.join(APP, decodeURIComponent(req.url.split("?")[0]).replace(/^\/$/, "/index.html"));
  if (!f.startsWith(APP) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
});

let fail = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fail++; };

// 在瀏覽器內建立測試資料：
// - 天氣：222 天前起每天都有紀錄；A區定植（38 天前）之前 30/20°C（每天 15 度日），之後 25/15°C（每天 10 度日）
// - 歷史季別：A區 222 天前定植、60 天後開採 → 實際需要 61×15 = 915 度日
// - A區（本季）：38 天前定植、還沒採收 → 已累積 39×10 = 390，還差 525 ÷ 10 = 53 天
// - B區：130 天前定植，有已售／未售採收與成本
function seed() {
  const t = today(), f = n => fmtD(addD(t, n));
  const weather = [];
  for (let i = -222; i <= 0; i++) weather.push(i < -38 ? { date: f(i), tmax: 30, tmin: 20, rh: null, rain: 0 } : { date: f(i), tmax: 25, tmin: 15, rh: null, rain: 0 });
  const archived = { id: "s1", archivedAt: f(-100), report: { plot: "A區", crop: "牛番茄", plants: 100, plantDate: f(-222), kgPerPlant: 3.2, gradePct: 60, avgPrice: 55, profit: 12000 },
    plot: { plot: "A區", crop: "牛番茄", plants: 100, date: f(-222), records: [{ type: "harv", date: f(-162), qty: 20, g1: 12, g2: 6, g3: 2 }] } };
  const plots = [
    { plot: "A區", crop: "牛番茄", plants: 120, date: f(-38), records: [{ type: "fert", date: f(-29), note: "追肥" }] },
    { plot: "B區", crop: "牛番茄", plants: 100, date: f(-130), records: [
      { type: "harv", date: f(-65), qty: 40, g1: 25, g2: 10, g3: 5, channel: "拍賣市場（果菜市場）", revenue: 2000 },
      { type: "harv", date: f(-70), qty: 30, g1: 20, g2: 8, g3: 2 },
      { type: "cost", date: f(-99), category: "肥料", amount: "1500", note: "" },
      { type: "harv", date: f(-50), qty: 50, g1: 30, g2: 15, g3: 5, channel: "直銷・宅配・市集", revenue: 4000 }] }];
  localStorage.clear();
  localStorage.setItem("farm-plots-v2", JSON.stringify(plots));
  localStorage.setItem("farm-archive-v1", JSON.stringify([archived]));
  localStorage.setItem("farm-weather", JSON.stringify(weather));
}

(async () => {
  await new Promise(r => server.listen(0, r));
  const url = "http://localhost:" + server.address().port + "/index.html";
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 420, height: 900 }, acceptDownloads: true, serviceWorkers: "block" });
  // 外部服務一律擋掉，測試結果不受網路影響（需要時各段用 pg.route 模擬，page route 優先）
  await ctx.route(/api\.open-meteo\.com|gstatic\.com/, r => r.abort());
  const pg = await ctx.newPage();
  const errs = [];
  pg.on("pageerror", e => errs.push(e.message));
  pg.on("dialog", d => d.accept());
  await pg.addInitScript(() => sessionStorage.setItem("farm-unlocked", "1"));
  await pg.goto(url);
  const reseed = async () => { await pg.evaluate("(" + seed.toString() + ")()"); await pg.reload(); await pg.waitForTimeout(300); };
  const recRow = (txt) => pg.evaluate(t => { document.querySelector(".seg-pane[data-tab=log]").hidden = false;
    return [...document.querySelectorAll(".rec")].find(x => x.innerText.includes(t)); }, txt);
  const clickSale = (mdTxt) => pg.evaluate(t => { document.querySelector(".seg-pane[data-tab=log]").hidden = false;
    [...document.querySelectorAll(".rec")].find(x => x.innerText.includes(t)).querySelector(".sale-btn").click(); }, mdTxt);
  const mdOf = (n) => pg.evaluate(n => md(addD(today(), n)), n);

  // 1) 同步／還原進來的天氣、行情：只收格式正確的欄位（&#39; 在 onclick 屬性裡會變回引號）
  await pg.evaluate(() => { localStorage.clear(); applySnapshot({
    weather: [{ date: "2026-12-01&#39;);window.__pwn=1;//", tmax: 20, tmin: 10 }, { date: "2026-12-02", tmax: "21", tmin: 11 }, { date: "2026-12-03", tmax: "x", tmin: 1 }],
    mktPrices: [{ id: "x&#39;);window.__pwn2=1;//", date: "2026-12-01", crop: "牛番茄", ch: "拍賣", g1: 50 }, { id: "mkt-9", date: "bad", crop: "牛番茄", g1: 1 }] }); });
  const w = await pg.evaluate(() => loadWeather()), m = await pg.evaluate(() => loadMkt());
  ok(w.length === 1 && w[0].date === "2026-12-02" && w[0].tmax === 21 && w[0].rain === 0, "天氣：丟棄壞日期／非數字溫度，數字轉 number");
  ok(m.length === 1 && m[0].id === "mkt-imp-0" && m[0].g1 === 50, "行情：不合法 id 改寫、壞日期丟棄");
  await pg.reload(); await pg.waitForTimeout(300);
  await pg.evaluate(() => go("tools")); await pg.waitForTimeout(200);
  await pg.evaluate(() => { window._wxRefresh && window._wxRefresh();
    [...document.querySelectorAll("button[onclick]")].filter(x => /saveWeather|saveMkt/.test(x.getAttribute("onclick"))).forEach(x => x.click()); });
  ok(!(await pg.evaluate(() => window.__pwn || window.__pwn2)), "天氣／行情刪除鈕不會執行注入的程式");

  // 2) 積熱預估：用歷史季別校正，頁首與預估卡一致
  await reseed();
  const fc = await pg.evaluate(() => gddForecast(load()[0]));
  ok(fc.status === "ok" && fc.req === 915 && fc.acc === 390 && fc.diff === 31, "積熱預估 req=915 acc=390 比一般天數晚 31 天：" + JSON.stringify({ s: fc.status, req: fc.req, acc: fc.acc, diff: fc.diff }));
  await pg.evaluate(() => { go("plots"); openPlot(0); }); await pg.waitForTimeout(300);
  const hdr = await pg.locator("#view-plots .prog-l").first().innerText();
  ok(hdr.includes("距採收 22 天・積熱估 " + await mdOf(53)), "A區頁首顯示積熱預估日：" + hdr.replace(/\s+/g, " "));
  ok(await pg.evaluate(() => { const e = document.querySelector(".gdd-fc"); return !!e && e.closest(".seg-pane").dataset.tab === "today"; }), "積熱預估卡在「今天」分頁");
  const pa = await pg.evaluate(() => { const a = phiAdvice(load()[0], fmtD(today()), 30); return { lv: a.lv, hs: fmtD(a.harvStart) }; });
  ok(pa.lv === "ok" && pa.hs === await pg.evaluate(() => fmtD(addD(today(), 53))), "用藥安全期以積熱預估開採日判斷：" + JSON.stringify(pa));
  await pg.evaluate(() => go("dash")); await pg.waitForTimeout(300);
  ok(!(await pg.locator("#view-dash").innerText()).includes("A區 牛番茄 預計"), "總覽「即將採收」用積熱預估（53 天後，不在 30 天清單內）");
  await pg.evaluate(() => { go("plots"); openPlot(0); }); await pg.waitForTimeout(200);
  // 沒有任何校正資料 → 不顯示預估（不用憑空的標準值）
  ok((await pg.evaluate(() => { localStorage.removeItem("farm-archive-v1"); const p = load(); p.splice(1, 1); save(p); return gddForecast(load()[0]).status; })) === "uncalibrated", "沒有已採收季別 → uncalibrated");

  // 3) 售價與通路
  await reseed();
  await pg.evaluate(() => { go("plots"); openPlot(1); }); await pg.waitForTimeout(300);
  const d70 = await mdOf(-70), d65 = await mdOf(-65);
  ok((await pg.evaluate(t => [...document.querySelectorAll(".rec")].find(x => x.innerText.includes(t)).querySelector(".sale-btn").textContent, d70)).includes("補售價"), "未填售價 → 「補售價」");
  ok((await pg.locator(".profit-card").count()) === 1, "還有未填售價 → 保留參考價試算卡");
  await clickSale(d70); await pg.selectOption("#m-ch", "自用／未售"); await pg.click("#m-save"); await pg.waitForTimeout(200);
  const a = await pg.evaluate(() => actualRevenue(load()[1]));
  ok(a.unpricedN === 0 && a.unpricedKg === 0 && a.rev === 6000 && a.soldKg === 90, "自用／未售算已結算、不計入售價：" + JSON.stringify({ n: a.unpricedN, rev: a.rev, kg: a.soldKg }));
  ok((await pg.locator(".profit-card").count()) === 0, "全部已結算 → 隱藏參考價試算卡（避免兩個毛利）");
  await clickSale(d65);
  ok((await pg.locator(".modal h3").innerText()).includes("修改售價") && (await pg.inputValue("#m-rev")) === "2000", "已填售價可修改，帶入原金額");
  await pg.fill("#m-rev", "2400"); await pg.click("#m-save"); await pg.waitForTimeout(200);
  ok((await pg.evaluate(() => load()[1].records[0].revenue)) === 2400, "修改寫回正確那筆（排序後的原始位置）");
  // 刪除：畫面依日期排序，要刪到正確那筆
  const before = await pg.evaluate(() => load()[1].records.length);
  await pg.evaluate(t => { document.querySelector(".seg-pane[data-tab=log]").hidden = false;
    [...document.querySelectorAll(".rec")].find(x => x.innerText.includes(t)).querySelector(".del").click(); }, d70);
  const left = await pg.evaluate(() => load()[1].records.map(r => r.qty || r.amount));
  ok(left.length === before - 1 && !left.includes(30), "刪除排序後的紀錄，刪到的是正確那筆");

  // 4) 季末封存
  await pg.evaluate(() => endSeasonModal()); await pg.waitForTimeout(200);
  ok((await pg.locator(".modal").innerText()).includes("本季成績單"), "成績單開啟");
  await pg.click("#es-ok"); await pg.waitForTimeout(300);
  ok((await pg.evaluate(() => load().map(p => p.plot).join())) === "A區" && (await pg.evaluate(() => loadArch().length)) === 2, "封存：B區移到歷史");
  ok((await pg.inputValue("#np")) === "B區" && (await pg.inputValue("#nn")) === "100", "封存後新增表單帶入同名田區與株數");
  ok((await pg.locator("#view-plots").innerText()).includes("過去的季別（2）"), "田區列表顯示過去的季別");

  // 5) 備份：下載包含全部資料，還原後一致
  await pg.evaluate(() => go("tools")); await pg.waitForTimeout(200);
  const [dl] = await Promise.all([pg.waitForEvent("download"), pg.evaluate(() => document.querySelector("#bk-exp").click())]);
  const bk = JSON.parse(fs.readFileSync(await dl.path(), "utf8"));
  ok(bk.version === 3 && ["weather", "mktPrices", "archive"].every(k => Array.isArray(bk[k])) && bk.weather.length === 223, "備份檔含天氣、行情、歷史季別");
  await pg.evaluate(() => { ["farm-weather", "farm-archive-v1"].forEach(k => localStorage.removeItem(k)); save([]); });
  const tmp = path.join(require("os").tmpdir(), "farm-bk-" + process.pid + ".json");
  fs.writeFileSync(tmp, JSON.stringify(bk));
  await pg.setInputFiles("#bk-file", tmp); await pg.waitForTimeout(400); fs.unlinkSync(tmp);
  ok((await pg.evaluate(() => [load().length, loadWeather().length, loadArch().length].join())) === "1,223,2", "還原後田區／天氣／歷史數量正確");
  ok((await pg.locator("#bk-res").innerText()).includes("2 季歷史"), "還原訊息列出歷史季別");
  // snapshot（雲端同步上傳的內容）也包含這些資料
  ok(await pg.evaluate(() => { const s = snapshot(); return ["weather", "mktPrices", "archive"].every(k => Array.isArray(s[k])); }), "雲端同步 snapshot 含天氣、行情、歷史");

  // 6) 天氣自動補齊（Open-Meteo 用 route 模擬）：只補缺的日子、不蓋手動紀錄、不補今天、壞資料丟棄
  await reseed();
  // A區 38 天前定植：定植後只留 -2、-1 兩天手動紀錄 → 覆蓋率不足
  await pg.evaluate(() => { const lo = fmtD(addD(today(), -38)), hi = fmtD(addD(today(), -2)), t = fmtD(today());
    saveWeather(loadWeather().filter(x => x.date < lo || (x.date >= hi && x.date < t))); });
  const om = await pg.evaluate(() => { const time = [], mx = [], mn = [], pr = [];
    for (let i = -92; i <= 0; i++) { time.push(fmtD(addD(today(), i))); mx.push(i === -1 ? 99 : i === -5 ? null : 25); mn.push(15); pr.push(i === -10 ? 3.24 : 0); }
    return { daily: { time, temperature_2m_max: mx, temperature_2m_min: mn, precipitation_sum: pr } }; });
  let omUp = true;
  await pg.route(/api\.open-meteo\.com/, r => omUp && r.request().url().includes("past_days=92") ? r.fulfill({ json: om }) : r.abort());
  ok((await pg.evaluate(() => gddForecast(load()[0]).status)) === "coverage", "定植後天氣紀錄不足 → coverage");
  await pg.evaluate(() => { go("plots"); openPlot(0); }); await pg.waitForTimeout(300);
  ok((await pg.locator(".gdd-fc").innerText()).includes("只記了 2 天"), "田區頁顯示紀錄不足與補齊按鈕");
  await pg.locator(".gdd-fc button").click(); await pg.waitForTimeout(400);
  const wf = await pg.evaluate(() => { const w = loadWeather(), g = d => w.find(x => x.date === fmtD(addD(today(), d)));
    return { auto: w.filter(x => x.src === "auto").length, m1: g(-1).tmax, m1src: g(-1).src || "", d5: !!g(-5), d0: !!g(0), rain: g(-10).rain }; });
  ok(wf.auto === 35 && wf.m1 === 25 && !wf.m1src && !wf.d5 && !wf.d0 && wf.rain === 3.2, "只補缺的 35 天，手動紀錄不被蓋、今天與缺值不補：" + JSON.stringify(wf));
  ok((await pg.locator("#view-plots .prog-l").first().innerText()).includes("積熱估 " + await mdOf(53)), "補齊後田區頁首出現積熱預估日");
  ok((await pg.locator(".gdd-fc").innerText()).includes("手動記的、也有自動補的"), "本季手動與自動混用 → 提醒溫室內溫度會偏差");
  ok((await pg.evaluate(() => cleanWeather([{ date: "2026-12-02", tmax: 1, tmin: 0, src: "auto" }, { date: "2026-12-03", tmax: 1, tmin: 0, src: "x" }]).map(x => x.src || "-").join())) === "auto,-",
    "同步／還原保留 src:auto，其他 src 丟棄");
  await pg.evaluate(() => go("tools")); await pg.waitForTimeout(200);
  ok((await pg.inputValue("#wx-date")) === await pg.evaluate(() => fmtD(today())), "氣候記錄日期預設今天");
  ok((await pg.evaluate(() => document.querySelector("#wx-result").innerText)).includes("自動"), "紀錄表標示自動補的日子");
  omUp = false;
  const nW = await pg.evaluate(() => loadWeather().length);
  await pg.evaluate(() => document.querySelector("#wx-fill").click()); await pg.waitForTimeout(300);
  ok((await pg.evaluate(() => document.querySelector("#wx-fill-res").textContent)).includes("連不上") && (await pg.evaluate(() => loadWeather().length)) === nW, "連不上氣象資料 → 顯示訊息、資料不變");
  await pg.unroute(/api\.open-meteo\.com/);
  // 紀錄表第一列是最新一筆；高溫警示看的是最近 7 天（之前誤用 14 筆裡較舊的 7 筆）
  const wt = await pg.evaluate(() => { const w = [];
    for (let i = -13; i <= 0; i++) w.push({ date: fmtD(addD(today(), i)), tmax: i > -7 ? 33 : 25, tmin: 15, rh: null, rain: 0 });
    saveWeather(w); window._wxRefresh(); const res = document.querySelector("#wx-result");
    return { first: res.querySelector("tbody td").textContent, hot: res.innerText.includes("近7天高溫") }; });
  ok(wt.first === (await pg.evaluate(() => fmtD(today()).slice(5))) && wt.hot, "紀錄表最新在上、高溫警示用最近 7 天：" + JSON.stringify(wt));

  // 7) 每天第一次開啟自動補齊：一天一次、失敗清標記下次再試、開了雲端同步但還沒拉過雲端就不補
  const autoN = () => pg.evaluate(() => loadWeather().filter(x => x.src === "auto").length);
  const mark = () => pg.evaluate(() => localStorage.getItem("farm-wx-autofill"));
  const reopen = async (prep) => { await pg.evaluate(prep); await pg.reload(); await pg.waitForTimeout(500); };
  await pg.route(/api\.open-meteo\.com/, r => r.request().url().includes("past_days=92") ? r.fulfill({ json: om }) : r.abort());
  await reopen(() => { localStorage.setItem("farm-weather", "[]"); localStorage.removeItem("farm-wx-autofill"); });
  const a7 = await autoN();
  ok(a7 === 91 && (await mark()) === await pg.evaluate(() => fmtD(today())), "開啟 App 自動補齊（92 天扣掉缺值 1 天）並記下今天已補：" + a7);
  await reopen(() => saveWeather(loadWeather().slice(1)));
  ok((await autoN()) === 90, "同一天再開不重複補");
  await pg.unroute(/api\.open-meteo\.com/);
  await reopen(() => localStorage.removeItem("farm-wx-autofill"));
  ok((await mark()) === null, "補齊失敗 → 清掉標記，下次開啟再試");
  await pg.route(/api\.open-meteo\.com/, r => r.request().url().includes("past_days=92") ? r.fulfill({ json: om }) : r.abort());
  await reopen(() => { localStorage.setItem("farm-sync", JSON.stringify({ auto: true, config: { projectId: "t" }, code: "t" })); localStorage.setItem("farm-weather", "[]"); });
  ok((await autoN()) === 0 && (await mark()) === null, "開了雲端同步、還沒拉過雲端 → 不補（避免被蓋掉或誤判衝突）");
  await pg.evaluate(() => { _syncReady = true; autoFillWeather(); }); await pg.waitForTimeout(300);
  ok((await autoN()) === 91, "拉過雲端（_syncReady）之後才補");
  await pg.unroute(/api\.open-meteo\.com/);
  await pg.evaluate(() => localStorage.removeItem("farm-sync"));

  ok(errs.length === 0, "沒有 JS 錯誤 " + (errs.length ? JSON.stringify(errs) : ""));
  await b.close(); server.close();
  console.log(fail ? "FAILED " + fail : "ALL PASS");
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
