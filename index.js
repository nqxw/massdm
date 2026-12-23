(() => {
/**
 * massdm 1.3.0 — Endcord / Revenge / Bunny
 * Fade massdm: scopes, exclude, ids, pacing.
 * 1.3: stop actually interrupts sleeps; 403/400 skip user (not full abort);
 * delay honored; MessageActions fallthrough; softer fail threshold.
 * Headers: modifyself DiscordDesktop Chrome 156 / Electron 42.11.11.
 */
  const storage = vendetta.plugin.storage;
  const logger = vendetta.logger;
  const metro = vendetta.metro;
  const ui = vendetta.ui || {};

  const log = (...a) => {
    try {
      if (logger?.log) logger.log("[massdm]", ...a);
    } catch (_) {}
  };
  const toast = (m) => {
    try {
      ui.toasts?.showToast?.(String(m));
    } catch (_) {}
    log(m);
  };
  const fbp = (...props) => {
    try {
      return metro.findByProps?.(...props) ?? null;
    } catch (_) {
      return null;
    }
  };
  const fbs = (n) => {
    try {
      return metro.findByStoreName?.(n) ?? null;
    } catch (_) {
      return null;
    }
  };

  let running = false;
  let abortFlag = false;
  let sleepResolve = null;
  let stats = { sent: 0, fail: 0, skip: 0, total: 0, status: "idle", last: "" };

  const BUILD = 676376;
  const DISCORD_VER = "1.0.9266";
  const CHROME_FULL = "156.0.8078.80";
  const ELECTRON = "42.11.11";
  const UA =
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/${DISCORD_VER} Chrome/${CHROME_FULL} Electron/${ELECTRON} Safari/537.36`;
  const SEC_CH_UA = `"Chromium";v="156", "Not_A Brand";v="24", "Google Chrome";v="156"`;

  const uuid4 = () =>
    "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });

  const b64json = (obj) => {
    const s = JSON.stringify(obj);
    try {
      if (typeof btoa === "function") return btoa(unescape(encodeURIComponent(s)));
    } catch (_) {}
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
    const str = unescape(encodeURIComponent(s));
    let out = "",
      i = 0;
    while (i < str.length) {
      const a = str.charCodeAt(i++),
        b = str.charCodeAt(i++),
        c = str.charCodeAt(i++);
      const bitmap = (a << 16) | ((b || 0) << 8) | (c || 0);
      out +=
        chars.charAt((bitmap >> 18) & 63) +
        chars.charAt((bitmap >> 12) & 63) +
        (isNaN(b) ? "=" : chars.charAt((bitmap >> 6) & 63)) +
        (isNaN(c) ? "=" : chars.charAt(bitmap & 63));
    }
    return out;
  };

  const xSuperProperties = () =>
    b64json({
      os: "Windows",
      browser: "Discord Client",
      device: "",
      system_locale: "en-US",
      browser_user_agent: UA,
      browser_version: DISCORD_VER,
      os_version: "10.0.19045",
      referrer: "",
      referring_domain: "",
      referrer_current: "",
      referring_domain_current: "",
      release_channel: "stable",
      client_build_number: BUILD,
      client_event_source: null,
      has_client_mods: false,
      client_launch_id: uuid4(),
      launch_signature: uuid4(),
      client_app_state: "focused",
    });

  const massHeaders = (token) => ({
    Authorization: token,
    "Content-Type": "application/json",
    "User-Agent": UA,
    Accept: "*/*",
    "Accept-Language": "en-US,en;q=0.9",
    Origin: "https://discord.com",
    Referer: "https://discord.com/channels/@me",
    "X-Discord-Locale": "en-US",
    "X-Discord-Timezone": "America/New_York",
    "X-Debug-Options": "bugReporterEnabled",
    "X-Super-Properties": xSuperProperties(),
    "Sec-CH-UA": SEC_CH_UA,
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": '"Windows"',
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
  });

  const getToken = () => {
    try {
      const Auth = fbs("AuthenticationStore") || fbp("getToken", "getId") || fbp("getToken");
      const t = Auth?.getToken?.();
      if (t && String(t).length > 20) return String(t);
    } catch (_) {}
    return null;
  };

  const get = (k, d) => {
    try {
      const v = storage[k];
      return v === undefined || v === null || v === "" ? d : v;
    } catch (_) {
      return d;
    }
  };
  const scope = () => String(get("scope", "dms")).toLowerCase().trim();
  const message = () => String(get("message", ""));
  const delayBase = () => {
    const n = Number(get("delaySec", "1.5"));
    if (!isFinite(n) || n < 0.5) return 0.5;
    return Math.min(30, n);
  };
  const parseExclude = () => {
    const o = {};
    try {
      const raw = get("excludeIds", "[]");
      const arr = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (Array.isArray(arr))
        arr.forEach((x) => {
          const id = String(x).trim();
          if (id) o[id] = true;
        });
    } catch (_) {}
    return o;
  };
  const isExcluded = (id) => (id == null ? false : !!parseExclude()[String(id)]);
  const parseIdList = () => {
    const raw = String(get("idList", "") || "");
    const ids = [],
      seen = {};
    raw.split(/[\s,;]+/).forEach((p) => {
      p = p.trim();
      if (!/^\d{5,}$/.test(p) || seen[p]) return;
      seen[p] = true;
      ids.push(p);
    });
    return ids;
  };

  /** Cancellable sleep — Stop wakes it immediately */
  const sleep = (ms) =>
    new Promise((resolve) => {
      if (abortFlag) {
        resolve();
        return;
      }
      sleepResolve = resolve;
      const t = setTimeout(() => {
        if (sleepResolve === resolve) sleepResolve = null;
        resolve();
      }, ms);
      // store timer so stop can clear
      sleepResolve._timer = t;
      sleepResolve._self = resolve;
    });

  const wakeSleep = () => {
    if (sleepResolve) {
      try {
        if (sleepResolve._timer) clearTimeout(sleepResolve._timer);
      } catch (_) {}
      const r = sleepResolve;
      sleepResolve = null;
      try {
        r();
      } catch (_) {}
    }
  };

  const jitter = (a, b) => a + Math.random() * (b - a);
  const shuffle = (arr) => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };

  const listPrivateChannels = () => {
    const out = [];
    const seen = {};
    const push = (ch) => {
      if (!ch?.id) return;
      const id = String(ch.id);
      if (seen[id]) return;
      seen[id] = true;
      out.push(ch);
    };
    try {
      const PCS = fbs("PrivateChannelStore") || fbp("getPrivateChannel", "getChannels");
      if (PCS?.getChannels) {
        const chs = PCS.getChannels();
        if (Array.isArray(chs)) chs.forEach(push);
        else if (chs && typeof chs === "object") Object.values(chs).forEach(push);
      }
      if (PCS?.getChannelIds && PCS?.getPrivateChannel) {
        try {
          (PCS.getChannelIds() || []).forEach((id) => push(PCS.getPrivateChannel(id)));
        } catch (_) {}
      }
    } catch (_) {}
    try {
      const CS = fbs("ChannelStore") || fbp("getChannel", "getMutablePrivateChannels");
      const m = CS?.getMutablePrivateChannels?.();
      if (m && typeof m === "object") Object.values(m).forEach(push);
    } catch (_) {}
    return out;
  };

  const friendIds = () => {
    const ids = [];
    const seen = {};
    const add = (id) => {
      id = String(id);
      if (!id || seen[id]) return;
      seen[id] = true;
      ids.push(id);
    };
    try {
      const RS = fbs("RelationshipStore") || fbp("isFriend", "getFriendIDs") || fbp("getRelationships");
      if (!RS) return ids;
      if (RS.getFriendIDs) {
        (RS.getFriendIDs() || []).forEach(add);
        return ids;
      }
      const rel = RS.getRelationships?.();
      if (rel && typeof rel === "object") {
        Object.keys(rel).forEach((id) => {
          const t = rel[id];
          if (t === 1 || t?.type === 1 || t === true) add(id);
        });
      }
    } catch (_) {}
    return ids;
  };

  const channelType = (ch) => {
    try {
      if (ch.type != null) return Number(ch.type);
    } catch (_) {}
    return -1;
  };

  const dmRecipientId = (ch) => {
    try {
      if (ch.recipientId) return String(ch.recipientId);
      if (ch.recipient_id) return String(ch.recipient_id);
      const r = ch.recipients?.[0];
      if (r) return String(r.id || r);
      if (ch.recipientIds?.[0]) return String(ch.recipientIds[0]);
      if (ch.rawRecipients?.[0]) return String(ch.rawRecipients[0].id || ch.rawRecipients[0]);
    } catch (_) {}
    return null;
  };

  const collectTargets = (sc) => {
    sc = (sc || scope()).toLowerCase();
    const targets = [];
    const seen = {};
    const add = (kind, userId, channelId, label) => {
      userId = userId != null ? String(userId) : null;
      channelId = channelId != null ? String(channelId) : null;
      if (userId && isExcluded(userId)) return;
      if (channelId && isExcluded(channelId)) return;
      const key = userId ? `u:${userId}` : `c:${channelId}`;
      if (seen[key]) return;
      seen[key] = true;
      targets.push({ kind, userId, channelId, label: label || userId || channelId });
    };

    const pcs = listPrivateChannels();

    if (["dms", "dm", "both", "all", "everyone"].includes(sc)) {
      pcs.forEach((ch) => {
        if (channelType(ch) === 3) return;
        const uid = dmRecipientId(ch);
        add("dm", uid, ch.id, uid || String(ch.id));
      });
    }

    if (["gcs", "gc", "groups", "group", "groupchats", "all", "everyone"].includes(sc)) {
      pcs.forEach((ch) => {
        if (channelType(ch) !== 3) return;
        add("gc", null, ch.id, `gc:${ch.id}`);
      });
    }

    if (["friends", "friend", "both", "all"].includes(sc)) {
      friendIds().forEach((uid) => {
        let cid = null;
        pcs.forEach((ch) => {
          if (channelType(ch) === 3) return;
          if (String(dmRecipientId(ch)) === String(uid)) cid = ch.id;
        });
        add("friend", uid, cid, uid);
      });
    }

    if (["ids", "list", "file"].includes(sc)) {
      parseIdList().forEach((uid) => {
        let cid = null;
        pcs.forEach((ch) => {
          if (channelType(ch) === 3) return;
          if (String(dmRecipientId(ch)) === String(uid)) cid = ch.id;
        });
        add("id", uid, cid, uid);
      });
    }

    return targets;
  };

  const dmStats = () => {
    const pcs = listPrivateChannels();
    let dms = 0,
      gcs = 0;
    pcs.forEach((ch) => {
      if (channelType(ch) === 3) gcs++;
      else dms++;
    });
    return {
      dms,
      gcs,
      friends: friendIds().length,
      exclude: Object.keys(parseExclude()).length,
      running,
    };
  };

  const apiPost = async (path, body, token) => {
    const headers = massHeaders(token);
    try {
      const API = fbp("post", "get", "put") || fbp("post", "get");
      if (API?.post) {
        try {
          const res = await API.post({ url: path, body });
          return { status: res?.status || 200, body: res?.body ?? res };
        } catch (err) {
          return { status: err?.status || 0, body: err?.body || null };
        }
      }
    } catch (_) {}
    const url = path.startsWith("http")
      ? path
      : `https://discord.com/api/v9${path.startsWith("/") ? path : `/${path}`}`;
    try {
      const r = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
      let b = null;
      try {
        b = JSON.parse(await r.text());
      } catch (_) {}
      return { status: r.status, body: b };
    } catch (e) {
      return { status: 0, body: null, error: e };
    }
  };

  const openDm = (token, userId) => apiPost("/users/@me/channels", { recipient_id: String(userId) }, token);
  const sendMsg = (token, channelId, content) =>
    apiPost(`/channels/${channelId}/messages`, { content: String(content) }, token);

  const sendOne = async (token, target, text) => {
    try {
      let cid = target.channelId;
      if (!cid && target.userId) {
        const open = await openDm(token, target.userId);
        if (open.status === 429) {
          const w = open.body?.retry_after || open.body?.retryAfter || 4;
          return { ok: false, ratelimit: true, wait: Number(w) || 4 };
        }
        if (open.status === 401) return { ok: false, fatal: true, status: 401 };
        if (open.status === 400 || open.status === 403) return { ok: false, skip: true, status: open.status };
        if (open.status !== 200 && open.status !== 201) return { ok: false, status: open.status };
        cid = open.body?.id;
        if (!cid) return { ok: false, status: open.status };
      }
      if (!cid) return { ok: false, status: 0 };

      // MessageActions only as attempt — always fall through on throw
      if (target.channelId) {
        try {
          const MA = fbp("sendMessage", "receiveMessage") || fbp("sendMessage");
          if (MA?.sendMessage) {
            const ret = MA.sendMessage(String(cid), { content: String(text) });
            if (ret && typeof ret.then === "function") await ret;
            return { ok: true };
          }
        } catch (_) {
          /* fall through to REST */
        }
      }

      const msg = await sendMsg(token, cid, text);
      if (msg.status === 429) {
        const w = msg.body?.retry_after || msg.body?.retryAfter || 8;
        return { ok: false, ratelimit: true, wait: Number(w) || 8 };
      }
      if (msg.status === 401) return { ok: false, fatal: true, status: 401 };
      if (msg.status === 400 || msg.status === 403) return { ok: false, skip: true, status: msg.status };
      if (msg.status === 200 || msg.status === 201) return { ok: true };
      return { ok: false, status: msg.status };
    } catch (e) {
      log("sendOne", String(e));
      return { ok: false, error: String(e) };
    }
  };

  const runMassdm = async (opts = {}) => {
    if (running) return toast("already running");
    const token = getToken();
    if (!token) return toast("no token");
    const text = opts.text != null ? String(opts.text) : message();
    if (!String(text).trim()) return toast("empty message");
    const sc = opts.scope || scope();
    const targets = collectTargets(sc);
    if (!targets.length) return toast(`no targets · ${sc}`);

    running = true;
    abortFlag = false;
    stats = { sent: 0, fail: 0, skip: 0, total: targets.length, status: "running", last: "" };
    toast(`massdm ${sc} → ${targets.length}`);

    const order = shuffle(targets);
    let consecutiveFail = 0;
    const base = opts.fast ? Math.min(delayBase(), 1.0) : delayBase();

    for (let i = 0; i < order.length; i++) {
      if (abortFlag) {
        stats.status = "aborted";
        break;
      }
      // only hard-stop after many *real* fails (not skips)
      if (consecutiveFail >= 40) {
        stats.status = "stopped_fails";
        toast("stopped · too many fails");
        break;
      }
      stats.last = order[i].label;
      const r = await sendOne(token, order[i], text);
      if (abortFlag) {
        stats.status = "aborted";
        break;
      }

      if (r.ok) {
        stats.sent++;
        consecutiveFail = 0;
      } else if (r.skip) {
        stats.skip++;
        // blocked / closed DM — skip, do not kill the run
        consecutiveFail = 0;
      } else if (r.ratelimit) {
        stats.fail++;
        stats.status = "ratelimit";
        toast("429 · abort");
        abortFlag = true;
        await sleep(Math.min(90, (Number(r.wait) || 8) + 2) * 1000);
        break;
      } else if (r.fatal) {
        stats.fail++;
        stats.status = `fatal_${r.status}`;
        toast(`fatal ${r.status} · stop`);
        abortFlag = true;
        break;
      } else {
        stats.fail++;
        consecutiveFail++;
        await sleep((base + jitter(0.5, 1.5)) * 1000);
      }

      if (abortFlag) {
        stats.status = "aborted";
        break;
      }

      // gap respects user delay — light jitter, optional longer rest every 5 sends (not 2)
      let gap = base + jitter(0.15, 0.45);
      if (!opts.fast && stats.sent > 0 && stats.sent % 5 === 0) {
        gap = Math.max(gap, base * 2 + jitter(0.3, 1.0));
      }
      await sleep(gap * 1000);
    }

    if (stats.status === "running") stats.status = "done";
    running = false;
    sleepResolve = null;
    toast(`done ${stats.sent}/${stats.total} fail ${stats.fail} skip ${stats.skip}`);
    log(JSON.stringify(stats));
  };

  const stopMassdm = () => {
    abortFlag = true;
    wakeSleep();
    if (!running) toast("not running");
    else toast("stopping…");
  };

  const onLoad = () => {
    try {
      if (storage.scope == null) storage.scope = "dms";
      if (storage.message == null) storage.message = "";
      if (storage.delaySec == null) storage.delaySec = "1.5";
      if (storage.excludeIds == null) storage.excludeIds = "[]";
      if (storage.idList == null) storage.idList = "";
    } catch (_) {}
    log("1.3 ready");
    toast("massdm 1.3");
  };
  const onUnload = () => {
    abortFlag = true;
    wakeSleep();
    running = false;
  };

  const Settings = () => {
    try {
      const React = metro.common?.React || fbp("useState", "createElement");
      const RN =
        ui.components?.General || metro.common?.ReactNative || fbp("View", "Text", "ScrollView", "TextInput");
      if (!React?.createElement) return null;
      const Forms = fbp("FormSection", "FormRow", "FormInput") || {};
      const { FormSection, FormInput } = Forms;
      const { useState, useEffect } = React;
      const Touch = RN.TouchableOpacity || RN.Pressable || "View";

      const Field = (label, key, ph, multi) => {
        const [val, setVal] = useState(String(storage[key] == null ? "" : storage[key]));
        const commit = (t) => {
          setVal(t);
          storage[key] = t;
        };
        if (FormInput)
          return React.createElement(FormInput, {
            title: label,
            value: val,
            placeholder: ph || "",
            onChange: commit,
          });
        return React.createElement(
          RN.View || "View",
          { style: { padding: 12 } },
          React.createElement(RN.Text || "Text", { style: { color: "#ccc", marginBottom: 4 } }, label),
          React.createElement(RN.TextInput || "TextInput", {
            value: val,
            placeholder: ph || "",
            placeholderTextColor: "#666",
            onChangeText: commit,
            multiline: !!multi,
            style: {
              backgroundColor: "#1a1a1a",
              color: "#fff",
              padding: 10,
              borderRadius: 8,
              minHeight: multi ? 90 : 40,
            },
          })
        );
      };
      const Btn = (label, color, fn) =>
        React.createElement(
          Touch,
          {
            onPress: fn,
            activeOpacity: 0.7,
            style: {
              backgroundColor: color || "#5865f2",
              marginHorizontal: 10,
              marginVertical: 6,
              padding: 14,
              borderRadius: 8,
              alignItems: "center",
            },
          },
          React.createElement(RN.Text || "Text", { style: { color: "#fff", fontWeight: "700" } }, label)
        );
      const Line = (t, c) =>
        React.createElement(
          RN.Text || "Text",
          { style: { color: c || "#aaa", paddingHorizontal: 12, paddingVertical: 3, fontSize: 12 } },
          t
        );

      const [tick, setTick] = useState(0);
      useEffect(() => {
        if (!running) return;
        const id = setInterval(() => setTick((x) => x + 1), 500);
        return () => clearInterval(id);
      }, [running, tick]);

      const bump = () => setTick((x) => x + 1);
      const st = dmStats();

      const kids = [
        Field("Message", "message", "text to send", true),
        Field("Scope", "scope", "dms | friends | gcs | both | all | ids", false),
        Field("Delay seconds", "delaySec", "1.5  (min 0.5)", false),
        Field("Exclude IDs JSON", "excludeIds", '["123"]', true),
        Field("ID list (scope=ids)", "idList", "ids comma or newline", true),
        Line(
          `status ${stats.status} · sent ${stats.sent}/${stats.total} · fail ${stats.fail} · skip ${stats.skip}` +
            (stats.last ? ` · last ${stats.last}` : ""),
          "#9cf"
        ),
        Line(`dms ${st.dms} · gcs ${st.gcs} · friends ${st.friends} · exclude ${st.exclude}`, "#7a7"),
        Btn(running ? "Running… (tap Stop)" : "Start massdm", running ? "#4e5058" : "#5865f2", () => {
          if (running) return;
          runMassdm({ scope: scope(), text: message(), fast: false }).finally(bump);
          bump();
        }),
        Btn("Start massdmfast", running ? "#4e5058" : "#3ba55d", () => {
          if (running) return;
          runMassdm({ scope: scope(), text: message(), fast: true }).finally(bump);
          bump();
        }),
        Btn("Stop", "#ed4245", () => {
          stopMassdm();
          bump();
        }),
        Btn("Preview count", "#4e5058", () => toast(`${scope()} → ${collectTargets(scope()).length}`)),
        Line(`DiscordDesktop · Chrome ${CHROME_FULL} · Electron ${ELECTRON}`, "#555"),
        Line("Stop wakes sleep · 403/400 skip · 401/429 abort · delay honored", "#555"),
      ];

      const body = FormSection
        ? React.createElement(FormSection, { title: "massdm 1.3.0" }, kids)
        : React.createElement(React.Fragment, null, kids);
      if (RN?.ScrollView)
        return React.createElement(
          RN.ScrollView,
          {
            style: { flex: 1 },
            contentContainerStyle: { paddingBottom: 160 },
            keyboardShouldPersistTaps: "handled",
            nestedScrollEnabled: true,
            showsVerticalScrollIndicator: true,
          },
          body
        );
      return body;
    } catch (e) {
      log("Settings", String(e));
      return null;
    }
  };

  return { onLoad, onUnload, settings: Settings };
})();
