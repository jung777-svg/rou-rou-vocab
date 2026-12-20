/* 柔柔背單字外部同步層
   - 進度先存這支手機（localStorage，跟原本公開版一樣），再背景同步到 Supabase
   - 兩支手機都打開同一個外部連結、輸入同一個同步碼，看到的就是同一份進度
   - 合併規則：已學字取聯集（不會因為另一支手機比較舊就被洗掉），
     每個字的練習次數取較多的一邊，電視時間同日取聯集，累積次數取較大值
   - 沒網路或同步失敗時不擋練習，下次打開或下次存檔會再同步 */
(function () {
  "use strict";

  function clone(o) { return JSON.parse(JSON.stringify(o || {})); }

  function mergeProgress(a, b) {
    var out = clone(a);
    Object.keys(b || {}).forEach(function (k) {
      var x = out[k], y = b[k];
      if (!x) { out[k] = clone(y); return; }
      var xp = x.practices || ((x.correct || 0) + (x.wrong || 0));
      var yp = y.practices || ((y.correct || 0) + (y.wrong || 0));
      var base = yp > xp ? clone(y) : clone(x);
      base.correct = Math.max(x.correct || 0, y.correct || 0);
      base.wrong = Math.max(x.wrong || 0, y.wrong || 0);
      base.practices = Math.max(xp, yp);
      var xi = x.introduced || "", yi = y.introduced || "";
      base.introduced = xi && yi ? (xi < yi ? xi : yi) : (xi || yi);
      out[k] = base;
    });
    return out;
  }

  function mergeStores(local, remote) {
    if (!remote || typeof remote !== "object" || !Object.keys(remote).length) return clone(local);
    if (!local || typeof local !== "object" || !Object.keys(local).length) return clone(remote);
    var newer = (remote._updatedAt || 0) > (local._updatedAt || 0) ? remote : local;
    var out = clone(newer);
    out.progress = mergeProgress(local.progress, remote.progress);

    var seen = {}, custom = [];
    (local.custom || []).concat(remote.custom || []).forEach(function (w) {
      var k = String(w.en || "").toLowerCase();
      if (k && !seen[k]) { seen[k] = true; custom.push(clone(w)); }
    });
    out.custom = custom;

    var lt = local.tv, rt = remote.tv;
    if (lt && rt && lt.date === rt.date) {
      var words = {}, merged = clone(newer.tv || lt);
      (lt.words || []).concat(rt.words || []).forEach(function (w) { words[w] = true; });
      merged.words = Object.keys(words);
      merged.remainingSec = Math.min(
        typeof lt.remainingSec === "number" ? lt.remainingSec : 1e9,
        typeof rt.remainingSec === "number" ? rt.remainingSec : 1e9);
      if (merged.remainingSec === 1e9) delete merged.remainingSec;
      out.tv = merged;
    }

    var ls = (local.stats || {}).totalPractice || 0;
    var rs = (remote.stats || {}).totalPractice || 0;
    out.stats = clone(newer.stats || {});
    out.stats.totalPractice = Math.max(ls, rs);

    var lc = (local.streak || {}).count || 0, rc = (remote.streak || {}).count || 0;
    out.streak = clone(lc >= rc ? (local.streak || {}) : (remote.streak || {}));

    out._updatedAt = Math.max(local._updatedAt || 0, remote._updatedAt || 0);
    return out;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { mergeStores: mergeStores };
    return;
  }

  var cfg = window.VOCAB_SYNC_CONFIG || {};
  var CODE_KEY = "rou-rou-vocab-sync-code";
  var bar = document.createElement("div");
  bar.style.cssText = "position:sticky;top:0;z-index:50;display:flex;gap:8px;align-items:center;" +
    "justify-content:center;padding:6px 10px;font-size:13px;background:#fff8e6;color:#7a5b00;" +
    "border-bottom:1px solid #f0dfae;text-align:center;flex-wrap:wrap";
  document.body.insertBefore(bar, document.body.firstChild);

  function setBar(text, buttonLabel, onClick) {
    bar.innerHTML = "";
    var span = document.createElement("span");
    span.textContent = text;
    bar.appendChild(span);
    if (buttonLabel) {
      var btn = document.createElement("button");
      btn.textContent = buttonLabel;
      btn.style.cssText = "border:1px solid #d9b64a;background:#fff;border-radius:999px;" +
        "padding:2px 12px;font-size:13px;cursor:pointer";
      btn.addEventListener("click", onClick);
      bar.appendChild(btn);
    }
  }

  if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
    setBar("同步尚未接上，進度先存在這支手機。");
    return;
  }

  function code() { try { return localStorage.getItem(CODE_KEY) || ""; } catch (e) { return ""; } }

  function rpc(name, payload) {
    return fetch(cfg.supabaseUrl.replace(/\/$/, "") + "/rest/v1/rpc/" + name, {
      method: "POST",
      headers: {
        "apikey": cfg.supabaseAnonKey,
        "Authorization": "Bearer " + cfg.supabaseAnonKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    }).then(function (r) {
      if (!r.ok) throw new Error("sync " + r.status);
      return r.json();
    });
  }

  var pushTimer = null, pushing = false, pushAgain = false;
  function push() {
    if (!code()) return;
    if (pushing) { pushAgain = true; return; }
    pushing = true;
    rpc("save_vocab_state", { p_code: code(), p_data: store }).then(function () {
      var d = new Date();
      setBar("已同步 " + String(d.getHours()).padStart(2, "0") + ":" +
        String(d.getMinutes()).padStart(2, "0") + "，兩邊進度一樣。", "換同步碼", askCode);
    }).catch(function () {
      setBar("同步失敗，進度已先存在這支手機，下次會再同步。", "重試", push);
    }).then(function () {
      pushing = false;
      if (pushAgain) { pushAgain = false; push(); }
    });
  }
  function schedulePush() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(push, 800);
  }

  var originalSave = window.save;
  window.save = function () {
    store._updatedAt = Date.now();
    originalSave();
    schedulePush();
  };

  function pull() {
    if (!code()) {
      setBar("輸入同步碼後，這支手機的進度就會跟另一邊一樣。", "輸入同步碼", askCode);
      return;
    }
    setBar("同步中…");
    rpc("get_vocab_state", { p_code: code() }).then(function (rows) {
      var remote = rows && rows[0] ? rows[0].data : null;
      var merged = mergeStores(store, remote);
      var changed = JSON.stringify(merged) !== JSON.stringify(store);
      store = merged;
      originalSave();
      if (typeof render === "function") render();
      if (!remote || changed) push();
      else {
        var d = new Date();
        setBar("已同步 " + String(d.getHours()).padStart(2, "0") + ":" +
          String(d.getMinutes()).padStart(2, "0") + "，兩邊進度一樣。", "換同步碼", askCode);
      }
    }).catch(function () {
      setBar("同步碼可能不正確，或目前沒網路。進度先存在這支手機。", "重新輸入同步碼", askCode);
    });
  }

  function askCode() {
    var v = window.prompt("請輸入同步碼（兩支手機要輸入同一個）：", "");
    if (v === null) return;
    v = v.trim();
    if (!v) return;
    try { localStorage.setItem(CODE_KEY, v); } catch (e) {}
    pull();
  }

  pull();
})();
