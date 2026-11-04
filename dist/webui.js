// src/webui/client.ts
var GROUP = "world:bili-video-pro";
var GROUP_TEXT = `${GROUP}:self-text`;
var GROUP_FRAMES = `${GROUP}:self-frames`;
var K = "worlds.bili-video-pro";
var AUTH_TEXT = {
  none: "\u672A\u767B\u5F55",
  pending: "\u7B49\u5F85\u626B\u7801",
  scanned: "\u5DF2\u626B\u7801\uFF0C\u7B49\u624B\u673A\u786E\u8BA4",
  authorized: "\u5DF2\u767B\u5F55",
  expired: "\u4E8C\u7EF4\u7801\u8FC7\u671F",
  error: "\u51FA\u9519"
};
var WINDOW_TEXT = { idle: "\u5173\u7740", browsing: "\u5F00\u7740", watching: "\u5F00\u7740", paused: "\u5F00\u7740" };
var PLAY_TEXT = { idle: "\u6CA1\u5728\u653E", browsing: "\u53EA\u5F00\u4E86\u9875\u9762", watching: "\u64AD\u653E\u4E2D", paused: "\u5DF2\u6682\u505C" };
var hhmm = (iso) => iso ? new Date(iso).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "\u2014";
var nextText = (iso) => {
  if (!iso) return "\u2014";
  const d = new Date(iso);
  const now = /* @__PURE__ */ new Date();
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return time;
  return `${d.getMonth() + 1}/${d.getDate()} ${time}`;
};
var clock = (s) => {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor(t % 3600 / 60);
  const r = t % 60;
  return `${h ? `${h}:` : ""}${h ? String(m).padStart(2, "0") : m}:${String(r).padStart(2, "0")}`;
};
var columns = (ctx) => {
  const el = ctx.ui.h("div");
  el.style.display = "grid";
  el.style.gap = "16px";
  el.style.gridTemplateColumns = "repeat(auto-fit, minmax(320px, 1fr))";
  el.style.alignItems = "stretch";
  return el;
};
var selfwatchPanel = {
  mount(ctx) {
    const { ui, root } = ctx;
    const err = ui.msgline();
    const summary = ui.sheet({
      title: "\u81EA\u5DF1\u770B",
      en: "self watch",
      desc: "\u4E0D\u5F00\u6D4F\u89C8\u5668\uFF0C\u6309\u6392\u671F\u81EA\u5DF1\u6311\u89C6\u9891\u770B\u3002\u4E0B\u9762\u4E24\u4E2A\u5F00\u5173\u4E92\u76F8\u72EC\u7ACB\uFF0C\u53EA\u5F00\u4E00\u4E2A\u4E5F\u80FD\u7528\u3002"
    });
    root.appendChild(summary.el);
    const summaryStats = ui.statgrid();
    const last = ui.msgline();
    summary.body.append(summaryStats, last, err);
    const cards = columns(ctx);
    root.appendChild(cards);
    const makeCard = (mode) => {
      const zh = mode === "text" ? "\u53EA\u770B\u6587\u5B57" : "\u5E26\u753B\u9762";
      const box = ui.sheet({
        title: zh,
        en: mode === "text" ? "text only" : "with frames",
        desc: mode === "text" ? "\u8BFB\u7B80\u4ECB\u3001\u5B57\u5E55\u3001\u5F39\u5E55\u548C\u70ED\u8BC4\u3002\u51E0\u4E4E\u4E0D\u82B1 token\u3002" : "\u518D\u62BD\u51E0\u5F20 480p \u622A\u56FE\u4E00\u8D77\u770B\u3002\u6BCF\u5F20\u7EA6 425\uFF5E550 token\uFF0C\u770B\u5F97\u8D8A\u591A\u8D8A\u8D35\u3002"
      });
      cards.appendChild(box.el);
      box.el.style.background = "var(--sheet-2)";
      box.el.style.border = "1px solid var(--line)";
      box.el.style.borderRadius = "12px";
      box.el.style.padding = "16px 18px";
      box.el.style.display = "flex";
      box.el.style.flexDirection = "column";
      box.el.style.height = "100%";
      box.el.style.boxSizing = "border-box";
      const bar = ui.rowbar();
      const toggle = ui.checkbox("\u5F00\u542F", {
        title: mode === "text" ? "\u6309\u6392\u671F\u81EA\u5DF1\u770B\u89C6\u9891\uFF0C\u53EA\u8BFB\u6587\u5B57" : "\u6309\u6392\u671F\u81EA\u5DF1\u770B\u89C6\u9891\uFF0C\u5E76\u5E26\u51E0\u5F20\u622A\u56FE",
        onChange: (checked) => void save(mode, checked)
      });
      const statePill = ui.pill("\u672A\u542F\u7528", "off");
      bar.append(toggle.el, statePill);
      box.body.append(bar);
      const stats = ui.statgrid();
      box.body.append(stats);
      const foot = ui.rowbar();
      foot.style.marginTop = "auto";
      foot.style.marginBottom = "0";
      const runBtn = ui.button("\u73B0\u5728\u770B\u4E00\u6B21", { variant: "primary", size: "sm", onClick: () => void card.run() });
      foot.append(ui.h("span", "grow"));
      if (mode === "frames") foot.append(ui.button("\u770B 2 \u5F20", { size: "sm", onClick: () => void card.run(2) }));
      foot.append(runBtn);
      box.body.append(foot);
      const cost = ui.h("div", null, mode === "text" ? "\u4E00\u6B21\u7EA6 1\uFF5E2k token" : "2 \u5F20\u7EA6 0.9k \xB7 9 \u5F20\u7EA6 4.5k token");
      cost.style.color = "var(--ink-dim)";
      cost.style.fontSize = "12px";
      cost.style.marginTop = "10px";
      box.body.append(cost);
      const card = {
        toggle,
        pill: statePill,
        stats,
        run: async (frames) => {
          const hold = ui.busy(mode === "text" ? "\u6B63\u5728\u770B\u4E00\u4E2A\u89C6\u9891\u2026" : "\u6B63\u5728\u770B\uFF0C\u62BD\u5E27\u8981\u4E00\u4F1A\u513F\u2026");
          const dis = ui.disable(toggle.input, runBtn);
          try {
            const r = await ctx.invoke("run", [{ mode, frames }]);
            ui.toast(r.message, "ok");
            await load();
            await ctx.refresh();
          } catch (e) {
            err.textContent = String(e);
            err.classList.add("bad");
          } finally {
            dis.dispose();
            hold.dispose();
          }
        },
        apply: (m) => {
          toggle.setChecked(m.enabled);
          statePill.className = m.enabled ? "pill on" : "pill off";
          statePill.textContent = m.enabled ? "\u5DF2\u542F\u7528" : "\u672A\u542F\u7528";
          stats.replaceChildren(
            ui.stat({ k: "\u4ECA\u5929", v: m.today, unit: "\u6B21" }),
            ui.stat({ k: "\u6BCF\u5929\u4E0A\u9650", v: m.max > 0 ? m.max : "\u4E0D\u9650", unit: m.max > 0 ? "\u6B21" : void 0 }),
            ui.stat({ k: "\u4E0B\u6B21\u6392\u671F", v: m.enabled ? nextText(m.next) : "\u2014" })
          );
        }
      };
      return card;
    };
    const textCard = makeCard("text");
    const framesCard = makeCard("frames");
    async function save(mode, on) {
      err.textContent = "";
      err.classList.remove("bad");
      try {
        const key = mode === "text" ? `${K}.selfText.enabled` : `${K}.selfFrames.enabled`;
        const message = await ctx.setConfig(mode === "text" ? GROUP_TEXT : GROUP_FRAMES, { [key]: on });
        if (message) ui.toast(message, "ok");
        await load();
        await ctx.refresh();
      } catch (e) {
        err.textContent = String(e);
        err.classList.add("bad");
        await load();
      }
    }
    async function load() {
      const s = await ctx.invoke("state");
      if (ctx.signal.aborted) return;
      textCard.apply(s.text);
      framesCard.apply(s.frames);
      const on = [s.text.enabled ? "\u6587\u5B57\u5F00" : "\u6587\u5B57\u5173", s.frames.enabled ? "\u753B\u9762\u5F00" : "\u753B\u9762\u5173"];
      summaryStats.replaceChildren(
        ui.stat({ k: "\u4ECA\u5929\xB7\u6587\u5B57", v: s.text.today, unit: "\u6B21" }),
        ui.stat({ k: "\u4ECA\u5929\xB7\u753B\u9762", v: s.frames.today, unit: "\u6B21" }),
        ui.stat({ k: "\u5F00\u5173", v: on.join(" \xB7 "), accent: s.text.enabled || s.frames.enabled })
      );
      last.textContent = s.lastTitle ? `\u4E0A\u6B21 ${hhmm(s.lastAt)}\u300A${s.lastTitle.slice(0, 28)}\u300B${s.lastMode === "frames" ? "\uFF08\u5E26\u753B\u9762\uFF09" : "\uFF08\u53EA\u770B\u6587\u5B57\uFF09"}` : "\u8FD8\u6CA1\u81EA\u5DF1\u770B\u8FC7\u3002";
      err.textContent = s.lastError ? `\u4E0A\u6B21\u51FA\u9519\uFF1A${s.lastError}` : "";
      err.classList.toggle("bad", Boolean(s.lastError));
    }
    ctx.interval(() => {
      void load().catch((e) => {
        err.textContent = String(e);
        err.classList.add("bad");
      });
    }, 3e3);
    void load().catch((e) => {
      err.textContent = String(e);
      err.classList.add("bad");
    });
  }
};
var playerPanel = {
  mount(ctx) {
    const { ui, root } = ctx;
    const card = ui.sheet({
      title: "\u4E00\u8D77\u770B",
      en: "watch together",
      desc: "\u5F00\u4E00\u4E2A\u771F\u7684 B \u7AD9\u7A97\u53E3\uFF0C\u4F60\u4FE9\u770B\u7684\u662F\u540C\u4E00\u4E2A\u753B\u9762\u3002\u7A97\u53E3\u5F00\u7740\u7684\u65F6\u5019\uFF0C\u5B83\u6BCF\u9694\u51E0\u79D2\u7ED9\u4F60\u4E00\u5F20\u89C2\u5BDF\u5E27\u3002"
    });
    root.appendChild(card.el);
    const stats = ui.statgrid();
    card.body.append(stats);
    const bar = ui.rowbar();
    const openBtn = ui.button("\u6253\u5F00 B \u7AD9\u7A97\u53E3", { variant: "primary", onClick: () => void act("browser-open") });
    const closeBtn = ui.button("\u5173\u95ED\u7A97\u53E3", { variant: "danger", onClick: () => void act("browser-close") });
    bar.append(openBtn, closeBtn);
    card.body.append(bar);
    const err = ui.msgline();
    const info = ui.h("div");
    card.body.append(info, err);
    const hint = ui.h("div", null, "\u7A97\u53E3\u5173\u7740\u3002\u70B9\u4E0A\u9762\u7684\u6309\u94AE\u6253\u5F00 B \u7AD9\uFF0C\u4E4B\u540E\u8FD9\u91CC\u4F1A\u663E\u793A\u5728\u653E\u4EC0\u4E48\u3001\u8FDB\u5EA6\u548C\u6700\u8FD1\u4E00\u5F20\u89C2\u5BDF\u5E27\u3002");
    hint.style.color = "var(--ink-dim)";
    hint.style.fontSize = "13px";
    hint.style.padding = "10px 0";
    const img = ui.h("img");
    img.alt = "\u6700\u8FD1\u4E00\u5F20\u89C2\u5BDF\u5E27";
    img.style.maxWidth = "100%";
    img.style.marginTop = "12px";
    img.style.borderRadius = "10px";
    img.style.cursor = "zoom-in";
    img.hidden = true;
    img.addEventListener("click", () => {
      if (img.src) ui.lightbox(img.src, "\u6700\u8FD1\u4E00\u5F20\u89C2\u5BDF\u5E27");
    });
    card.body.append(img);
    let shownAt = null;
    let url = null;
    async function act(method) {
      err.textContent = "";
      err.classList.remove("bad");
      const hold = ui.busy(method === "browser-open" ? "\u6B63\u5728\u6253\u5F00\u6D4F\u89C8\u5668\u7A97\u53E3\u2026" : "\u6B63\u5728\u5173\u95ED\u2026");
      const dis = ui.disable(openBtn, closeBtn);
      try {
        const r = await ctx.invoke(method);
        ui.toast(r.message, "ok");
        await load();
        await ctx.refresh();
      } catch (e) {
        err.textContent = String(e);
        err.classList.add("bad");
      } finally {
        dis.dispose();
        hold.dispose();
      }
    }
    async function load() {
      const s = await ctx.invoke("state");
      if (ctx.signal.aborted) return;
      const open = s.mode !== "idle";
      openBtn.disabled = open;
      closeBtn.disabled = !open;
      openBtn.style.display = open ? "none" : "";
      closeBtn.style.display = open ? "" : "none";
      stats.replaceChildren(
        ui.stat({ k: "\u7A97\u53E3", v: WINDOW_TEXT[s.mode], accent: open }),
        ui.stat({ k: "\u64AD\u653E", v: PLAY_TEXT[s.mode] }),
        ui.stat({ k: "\u767B\u5F55", v: s.login ? s.uname || "\u5DF2\u767B\u5F55" : "\u672A\u767B\u5F55" })
      );
      info.replaceChildren(
        open ? ui.kv([
          { k: "\u9875\u9762", v: s.url || "\u2014" },
          { k: "\u89C6\u9891", v: s.video ? `${s.video.title}\uFF08${s.video.owner}\uFF0C${clock(s.video.duration)}\uFF09` : "\u2014" },
          {
            k: "\u8FDB\u5EA6",
            v: s.playback ? `${clock(s.playback.t)} / ${clock(s.playback.duration)} \xB7 ${s.playback.paused ? "\u6682\u505C" : "\u64AD\u653E"} \xB7 ${s.playback.width}\xD7${s.playback.height}` : "\u2014"
          },
          { k: "\u5019\u9009\u5E27", v: `${s.samples} \u5F20\uFF08\u6BCF 0.5 \u79D2\u53D6\u4E00\u5F20\uFF09` },
          { k: "\u5B57\u5E55", v: s.subtitle ?? "\u6CA1\u6709" },
          { k: "\u89C6\u9891\u5F39\u5E55", v: `${s.danmaku} \u6761` }
        ]) : hint
      );
      if (s.lastMontageAt && s.lastMontageAt !== shownAt) {
        shownAt = s.lastMontageAt;
        const blob = await ctx.invokeBinary("montage");
        if (ctx.signal.aborted) return;
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(blob);
        img.src = url;
        img.hidden = false;
      } else if (!s.lastMontageAt) {
        img.hidden = true;
      }
    }
    ctx.own({ dispose: () => {
      if (url) URL.revokeObjectURL(url);
    } });
    ctx.interval(() => {
      void load().catch((e) => {
        err.textContent = String(e);
        err.classList.add("bad");
      });
    }, 2e3);
    void load().catch((e) => {
      err.textContent = String(e);
      err.classList.add("bad");
    });
  }
};
var authPanel = {
  mount(ctx) {
    const { ui, root } = ctx;
    const card = ui.sheet({
      title: "B \u7AD9\u6388\u6743",
      en: "bilibili sign-in",
      desc: "\u4E24\u79CD\u90FD\u884C\uFF1A\u5728\u8FD9\u91CC\u626B\u7801\uFF0C\u6216\u76F4\u63A5\u5728 B \u7AD9\u7A97\u53E3\u91CC\u767B\u5F55\u2014\u2014\u7A97\u53E3\u91CC\u767B\u5F55\u7684 cookie \u4F1A\u81EA\u52A8\u6536\u56DE\u6765\uFF0C\u91CD\u542F\u4E5F\u8FD8\u5728\u3002\u767B\u5F55\u540E\u624D\u6709\u5B57\u5E55\u3001\u9AD8\u753B\u8D28\u548C\u8BC4\u8BBA\u3002"
    });
    root.appendChild(card.el);
    const body = ui.h("div");
    const qrBox = ui.h("div");
    qrBox.style.margin = "12px 0";
    const err = ui.msgline();
    card.body.append(body, qrBox, err);
    let polling = false;
    let shownQrAt = null;
    let lastSig = "";
    const act = async (method) => {
      err.textContent = "";
      try {
        const r = await ctx.invoke(method);
        if (r && typeof r === "object" && r.message) ui.toast(r.message, "ok");
        lastSig = "";
        await load();
      } catch (e) {
        err.textContent = String(e);
      }
    };
    const showQr = async (startedAt) => {
      if (shownQrAt === startedAt) return;
      shownQrAt = startedAt;
      qrBox.replaceChildren();
      if (!startedAt) return;
      const blob = await ctx.invokeBinary("qr");
      if (ctx.signal.aborted) return;
      const img = ui.h("img");
      img.alt = "\u767B\u5F55\u4E8C\u7EF4\u7801";
      img.width = 240;
      img.height = 240;
      img.style.background = "#fff";
      img.style.padding = "8px";
      img.style.borderRadius = "10px";
      img.src = URL.createObjectURL(blob);
      ctx.own({ dispose: () => URL.revokeObjectURL(img.src) });
      qrBox.append(img);
    };
    async function load() {
      const s = await ctx.invoke("state");
      if (ctx.signal.aborted) return;
      polling = s.status === "pending" || s.status === "scanned";
      const sig = JSON.stringify(s);
      if (sig === lastSig) return;
      lastSig = sig;
      body.replaceChildren();
      const state = ui.rowbar();
      state.append(ui.pill(AUTH_TEXT[s.status], s.isLogin ? "on" : "off"));
      if (s.uname) state.append(ui.h("span", null, s.uname));
      if (s.expiresAt) state.append(ui.h("span", null, `cookie \u6709\u6548\u671F\u81F3 ${s.expiresAt.slice(0, 10)}`));
      state.append(ui.h("span", "grow"));
      state.append(ui.h("span", null, `cookie ${s.cookies} \u4E2A${s.browserOpen ? "" : " \xB7 \u7A97\u53E3\u5173\u7740"}`));
      body.append(state);
      const row = ui.rowbar();
      const loginBtn = ui.button("\u5728\u7A97\u53E3\u91CC\u767B\u5F55", { variant: s.isLogin ? "plain" : "primary", onClick: () => void act("login") });
      loginBtn.title = "\u6253\u5F00 B \u7AD9\u767B\u5F55\u9875\uFF1B\u5728\u7A97\u53E3\u91CC\u767B\u5F55\u5B8C\uFF0Ccookie \u4F1A\u81EA\u52A8\u6536\u56DE\u6765";
      const harvestBtn = ui.button("\u4ECE\u6D4F\u89C8\u5668\u56DE\u6536", { onClick: () => void act("harvest") });
      harvestBtn.title = "\u73B0\u5728\u5C31\u53BB\u7A97\u53E3\u91CC\u8BFB\u4E00\u6B21 cookie";
      row.append(loginBtn);
      row.append(ui.button(s.isLogin ? "\u91CD\u65B0\u626B\u7801" : "\u626B\u7801\u767B\u5F55", { variant: s.isLogin ? "plain" : "primary", onClick: () => void act("start") }));
      row.append(harvestBtn);
      row.append(ui.button("\u6838\u9A8C\u767B\u5F55", { onClick: () => void act("refresh") }));
      if (s.status !== "none" || s.isLogin) row.append(ui.button("\u767B\u51FA", { variant: "danger", onClick: () => void act("logout") }));
      body.append(row);
      if (s.detail) body.append(ui.msgline(s.detail, s.status === "error"));
      await showQr(polling ? s.startedAt : null);
    }
    ctx.interval(() => {
      void load().catch((e) => {
        err.textContent = String(e);
      });
    }, 3e3);
    void load().catch((e) => {
      err.textContent = String(e);
    });
  }
};
var bundle = { panels: { auth: authPanel, player: playerPanel, selfwatch: selfwatchPanel } };
var client_default = bundle;
export {
  client_default as default
};
