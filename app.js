/* AI 비서실 웹 대시보드
 * - Google 로그인 게이트: 세션 토큰은 sessionStorage 에만 둔다.
 * - 탭 1 비서실 지시: 대상 선택 → 1회 질문 → 25초 폴링 → 화면에 띄우면 즉시 ack.
 * - 탭 2 에이전트 채팅방: 28초마다 피드 동기화, 말풍선 대화, 정리·되돌리기는 화면에서만.
 * - 프론트엔드에는 비밀값이 없다. config.js 에는 GOOGLE_CLIENT_ID 와 RELAY_URL 만.
 */
(function () {
  "use strict";

  var CONFIG = Object.assign({ GOOGLE_CLIENT_ID: "", RELAY_URL: "" }, window.AI_OFFICE_CONFIG || {});
  var KEY = {
    session: "aiOffice.session",
    tab: "aiOffice.tab",
    mode: "aiOffice.roomMode",
    turns: "aiOffice.meetingTurns",
    activeRoom: "aiOffice.activeRoom",
  };
  var POLL = { desk: 25000, room: 28000 };
  var ALLOWED_TURNS = [4, 6, 8];
  var COMPACT_KEEP = 12;

  var PERSONA = {
    pickle: { name: "피클AI", kind: "pickle", initial: "피" },
    muse: { name: "메타 뮤즈", kind: "muse", initial: "뮤" },
    user: { name: "나", kind: "user", initial: "나" },
  };

  var HEADER_RE = /^\s*\[자동 회의\s*(\d+)\s*\/\s*(\d+)\]\s*([^\n]*)(?:\n|$)/;

  var state = {
    preview: false,
    session: null,
    tab: "desk",
    deskTarget: "muse",
    deskItems: [],
    rooms: [],
    activeRoomId: null,
    newRoomMode: "meeting",
    newRoomTurns: 4,
    newRoomTarget: "muse",
    newRoomAttachment: null,
    roomAttachment: null,
    feed: [],
    mode: "single",
    turns: 4,
    compact: false,
    deskTimer: null,
    roomTimer: null,
    busyDesk: false,
    busyRoom: false,
    googleTries: 0,
  };

  function $(id) { return document.getElementById(id); }

  function storageGet(key) {
    try { return sessionStorage.getItem(key); } catch (err) { return null; }
  }
  function storageSet(key, value) {
    try { sessionStorage.setItem(key, value); } catch (err) { /* 사파리 프라이빗 모드 등 */ }
  }
  function storageRemove(key) {
    try { sessionStorage.removeItem(key); } catch (err) { /* 무시 */ }
  }

  // ---------- 작은 UI 도우미 ----------
  function toast(text) {
    var box = document.createElement("div");
    box.className = "toast";
    box.textContent = text;
    document.body.appendChild(box);
    setTimeout(function () { box.remove(); }, 3600);
  }

  function timeLabel(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    var hh = String(d.getHours()).padStart(2, "0");
    var mm = String(d.getMinutes()).padStart(2, "0");
    return hh + ":" + mm;
  }

  function speakerOf(source) {
    return source === "pickle" ? PERSONA.pickle : PERSONA.muse;
  }

  function parseMeeting(message) {
    var text = String(message || "");
    var m = text.match(HEADER_RE);
    if (!m) return { isMeeting: false, turn: 0, max: 0, topic: "", rest: text };
    return {
      isMeeting: true,
      turn: Number(m[1]),
      max: Number(m[2]),
      topic: m[3].trim(),
      rest: text.slice(m[0].length),
    };
  }

  // ---------- API ----------
  function api(path, options) {
    options = options || {};
    if (state.preview) {
      return Promise.reject({ code: "preview", message: "샘플 미리보기에서는 서버로 보내지 않습니다." });
    }
    var base = String(CONFIG.RELAY_URL || "").replace(/\/+$/, "");
    if (!base) {
      return Promise.reject({ code: "relay_not_configured", message: "config.js 의 RELAY_URL 이 비어 있습니다." });
    }
    var headers = { Accept: "application/json" };
    if (options.body) headers["Content-Type"] = "application/json";
    if (state.session && state.session.token) headers.Authorization = "Bearer " + state.session.token;

    return fetch(base + path, {
      method: options.method || "GET",
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    }).then(function (res) {
      if (res.status === 401) {
        handleUnauthorized();
        throw { code: "unauthorized", message: "세션이 만료되었습니다." };
      }
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          throw { code: data.detail || ("HTTP " + res.status), status: res.status, message: data.detail || ("HTTP " + res.status) };
        }
        return data;
      });
    });
  }

  // ---------- 세션 · 로그인 ----------
  function loadSession() {
    var raw = storageGet(KEY.session);
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.token) return null;
      if (parsed.expiresAt && Date.now() > parsed.expiresAt) return null;
      return parsed;
    } catch (err) {
      return null;
    }
  }

  function saveSession(payload) {
    var session = {
      token: payload.token,
      email: payload.email || "",
      expiresAt: Date.now() + (Number(payload.expires_in) || 86400) * 1000,
    };
    state.session = session;
    storageSet(KEY.session, JSON.stringify(session));
    return session;
  }

  function clearSession() {
    state.session = null;
    storageRemove(KEY.session);
    stopTimers();
  }

  function setLoginStatus(text, info) {
    var node = $("login-status");
    node.textContent = text || "";
    node.classList.toggle("info", !!info);
  }

  function showLogin(message) {
    $("app-screen").classList.add("hidden");
    $("login-screen").classList.remove("hidden");
    setLoginStatus(message || "", !message);
    tryInitGoogle();
  }

  function showApp() {
    $("login-screen").classList.add("hidden");
    $("app-screen").classList.remove("hidden");
    $("whoami").textContent = state.session && state.session.email ? state.session.email : "";
    switchTab(state.tab, true);
    startTimers();
    refreshRoom();
    refreshDesk();
    tryInitGoogle();
  }

  function handleUnauthorized() {
    var hadSession = !!state.session;
    clearSession();
    showLogin(hadSession ? "세션이 만료되었습니다. 다시 로그인해 주세요." : "로그인이 필요합니다.");
  }

  function onGoogleCredential(response) {
    if (!response || !response.credential) {
      setLoginStatus("Google 로그인 응답을 받지 못했습니다.");
      return;
    }
    setLoginStatus("확인 중…", true);
    api("/api/auth/google", { method: "POST", body: { id_token: response.credential } })
      .then(function (data) {
        saveSession(data);
        setLoginStatus("");
        showApp();
      })
      .catch(function (err) {
        if (err && err.code === "relay_not_configured") {
          setLoginStatus("config.js 의 RELAY_URL 을 먼저 채워 주세요.");
          return;
        }
        if (err && err.message && err.message !== "unauthorized") {
          setLoginStatus("로그인에 실패했습니다: " + err.message);
        }
      });
  }

  function tryInitGoogle() {
    if (!$("google-button")) return;
    if (state.session) return;
    if (!CONFIG.GOOGLE_CLIENT_ID) {
      setLoginStatus("config.js 의 GOOGLE_CLIENT_ID 가 비어 있습니다. 값을 채운 뒤 새로고침하세요.", true);
      return;
    }
    if (!(window.google && window.google.accounts && window.google.accounts.id)) {
      // GIS 스크립트가 아직 로드되지 않았으면 잠깐씩 다시 시도한다
      state.googleTries += 1;
      if (state.googleTries < 20) setTimeout(tryInitGoogle, 400);
      else setLoginStatus("Google 로그인 스크립트를 불러오지 못했습니다. 네트워크를 확인하세요.");
      return;
    }
    var slot = $("google-button");
    if (slot.dataset.ready === "1") return;
    try {
      window.google.accounts.id.initialize({ client_id: CONFIG.GOOGLE_CLIENT_ID, callback: onGoogleCredential });
      window.google.accounts.id.renderButton(slot, {
        theme: "filled_black",
        size: "large",
        type: "standard",
        text: "signin_with",
        shape: "pill",
        locale: "ko",
      });
      slot.dataset.ready = "1";
      setLoginStatus("");
    } catch (err) {
      setLoginStatus("Google 로그인을 초기화하지 못했습니다. 클라이언트 ID 를 확인하세요.");
    }
  }

  window.__onGoogleLoaded = function () { tryInitGoogle(); };

  // ---------- 탭 ----------
  function switchTab(tab, silent) {
    state.tab = tab === "room" ? "room" : "desk";
    if (!silent) storageSet(KEY.tab, state.tab);
    var desk = state.tab === "desk";
    $("tab-btn-desk").classList.toggle("is-active", desk);
    $("tab-btn-room").classList.toggle("is-active", !desk);
    $("tab-btn-desk").setAttribute("aria-selected", String(desk));
    $("tab-btn-room").setAttribute("aria-selected", String(!desk));
    $("tab-desk").classList.toggle("hidden", !desk);
    $("tab-room").classList.toggle("hidden", desk);
    if (!desk) {
      refreshRoom();
      renderRoom(true);
    } else {
      refreshDesk();
      renderDesk();
    }
  }

  // ---------- 탭 1: 비서실 지시 ----------
  function deskTargetUI() {
    var buttons = document.querySelectorAll("#desk-target .seg");
    Array.prototype.forEach.call(buttons, function (btn) {
      var on = btn.dataset.target === state.deskTarget;
      btn.classList.toggle("is-active", on);
      btn.setAttribute("aria-pressed", String(on));
    });
  }

  var deskAckQueue = [];

  function isDeskItem(item) {
    return !item.meeting_id;
  }

  function mergeDeskItems(items) {
    var changed = false;
    items.forEach(function (item) {
      if (!isDeskItem(item)) return;
      var found = null;
      for (var i = 0; i < state.deskItems.length; i += 1) {
        if (state.deskItems[i].id === item.id) { found = state.deskItems[i]; break; }
      }
      if (found) {
        Object.assign(found, item);
        changed = true;
      } else {
        state.deskItems.unshift(item);
        changed = true;
      }
    });
    if (changed) state.deskItems.sort(function (a, b) {
      return String(b.created_at || "").localeCompare(String(a.created_at || ""));
    });
    return changed;
  }

  function renderDesk() {
    var list = $("desk-list");
    list.textContent = "";
    if (!state.deskItems.length) {
      var empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "아직 보낸 지시가 없습니다.";
      list.appendChild(empty);
      return;
    }
    state.deskItems.forEach(function (item) {
      var card = document.createElement("article");
      card.className = "desk-card" + (item.status === "done" ? " is-done" : "");
      card.dataset.target = item.source === "pickle" ? "pickle" : "muse";

      var top = document.createElement("div");
      top.className = "desk-top";

      var who = document.createElement("span");
      who.className = "desk-target";
      var dot = document.createElement("span");
      dot.className = "dot " + (item.source === "pickle" ? "dot-pickle" : "dot-muse");
      who.appendChild(dot);
      who.appendChild(document.createTextNode(item.source === "pickle" ? "피클AI" : "메타 뮤즈"));
      top.appendChild(who);

      var when = document.createElement("span");
      when.textContent = timeLabel(item.created_at);
      top.appendChild(when);
      card.appendChild(top);

      var q = document.createElement("p");
      q.className = "desk-q";
      q.textContent = item.message;
      card.appendChild(q);

      if (item.reply) {
        var a = document.createElement("p");
        a.className = "desk-a";
        a.textContent = item.reply;
        card.appendChild(a);
      }

      var stateLine = document.createElement("div");
      stateLine.className = "desk-state " + (item.status === "done" ? "done" : "pending");
      stateLine.textContent = item.status === "done" ? "답변 도착" : "답변 대기 중…";
      card.appendChild(stateLine);

      list.appendChild(card);
    });
  }

  function sendDesk(event) {
    if (event) event.preventDefault();
    var input = $("desk-input");
    var text = (input.value || "").trim();
    if (!text || state.busyDesk) return;
    state.busyDesk = true;
    $("desk-send").disabled = true;
    api("/api/muse-chat/send", {
      method: "POST",
      body: { message: text, target: state.deskTarget, meeting_turns: 1 },
    })
      .then(function (data) {
        input.value = "";
        if (data.item) {
          mergeDeskItems([data.item]);
          renderDesk();
        }
        refreshDesk();
      })
      .catch(function (err) {
        if (err && err.code !== "unauthorized") toast("보내지 못했습니다: " + (err.message || err.code));
      })
      .then(function () {
        state.busyDesk = false;
        $("desk-send").disabled = false;
      });
  }

  function refreshDesk() {
    if (!state.session || state.preview) return;
    api("/api/muse-chat/replies?unacked=true&limit=30")
      .then(function (data) {
        var items = (data.items || []).filter(isDeskItem);
        if (!items.length) return;
        mergeDeskItems(items);
        renderDesk();               // 화면에 띄운 뒤
        var ids = items.map(function (item) { return item.id; });
        return api("/api/muse-chat/ack", { method: "POST", body: { ids: ids } }); // 즉시 확인 처리
      })
      .catch(function () { /* 폴링 실패는 조용히 넘기고 다음 주기에 다시 */ });
  }

  // ---------- 탭 2: 에이전트 채팅방 ----------
  function avatarNode(persona) {
    var av = document.createElement("div");
    av.className = "avatar";
    av.setAttribute("aria-hidden", "true");
    av.textContent = persona.initial;
    return av;
  }

  function metaRow(persona, iso, turnChip) {
    var meta = document.createElement("div");
    meta.className = "msg-meta";
    var name = document.createElement("span");
    name.className = "msg-name";
    name.textContent = persona.name;
    meta.appendChild(name);
    if (turnChip) {
      var chip = document.createElement("span");
      chip.className = "turn-chip";
      chip.textContent = turnChip;
      meta.appendChild(chip);
    }
    var time = document.createElement("span");
    time.className = "msg-time";
    time.textContent = timeLabel(iso);
    meta.appendChild(time);
    return meta;
  }

  function bubbleNode(persona, text, iso, turnChip) {
    var wrap = document.createElement("div");
    wrap.className = "msg is-" + persona.kind;
    var body = document.createElement("div");
    body.className = "msg-body";
    body.appendChild(metaRow(persona, iso, turnChip));
    var bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = text;
    body.appendChild(bubble);
    if (persona === PERSONA.user) {
      wrap.appendChild(body);
      wrap.appendChild(avatarNode(persona));
    } else {
      wrap.appendChild(avatarNode(persona));
      wrap.appendChild(body);
    }
    return wrap;
  }

  function typingNode(persona) {
    var wrap = document.createElement("div");
    wrap.className = "msg is-" + persona.kind;
    var body = document.createElement("div");
    body.className = "msg-body";
    body.appendChild(metaRow(persona, null, null));
    var dots = document.createElement("div");
    dots.className = "typing";
    dots.appendChild(document.createElement("i"));
    dots.appendChild(document.createElement("i"));
    dots.appendChild(document.createElement("i"));
    body.appendChild(dots);
    wrap.appendChild(avatarNode(persona));
    wrap.appendChild(body);
    return wrap;
  }

  function relayBadge(turn, max, targetName, isLast) {
    var badge = document.createElement("div");
    badge.className = "relay-badge";
    badge.textContent = "🤝 회의 " + turn + "/" + max + " · " + targetName + "에게 전달 중" + (isLast ? " · 마지막 턴" : "");
    return badge;
  }

  function meetingStartBadge(turn, max) {
    var badge = document.createElement("div");
    badge.className = "relay-badge";
    badge.textContent = "🤝 자동 회의 " + turn + "/" + max + " 시작";
    return badge;
  }

  function feedBlocks(items) {
    var blocks = [];
    items.forEach(function (item) {
      var parsed = parseMeeting(item.message);
      var chip = item.meeting_id && parsed.isMeeting ? parsed.turn + "/" + parsed.max : null;

      if (item.meeting_id && parsed.isMeeting) {
        if (parsed.turn <= 1) {
          blocks.push([meetingStartBadge(parsed.turn, parsed.max)]);
          blocks.push([bubbleNode(PERSONA.user, parsed.topic || parsed.rest, item.created_at, chip)]);
        } else {
          var target = speakerOf(item.source);
          blocks.push([relayBadge(parsed.turn, parsed.max, target.name, Number(item.turns_left) === 0)]);
        }
      } else {
        blocks.push([bubbleNode(PERSONA.user, item.message, item.created_at, chip)]);
      }

      var speaker = speakerOf(item.source);
      if (item.reply) {
        blocks.push([bubbleNode(speaker, item.reply, item.replied_at, chip)]);
      } else if (item.status === "pending") {
        if (item.meeting_id && parsed.isMeeting && parsed.turn <= 1) {
          blocks.push([typingNode(speaker)]);
        } else if (item.meeting_id) {
          blocks.push([typingNode(speaker)]);
        } else {
          blocks.push([typingNode(speaker)]);
        }
      }
    });
    return blocks;
  }

  function renderRoomView() {
    var listView = $("room-list-view");
    var activeView = $("room-active-view");
    if (!listView || !activeView) return;
    if (!state.activeRoomId) {
      listView.classList.remove("hidden");
      activeView.classList.add("hidden");
      renderRoomList();
    } else {
      listView.classList.add("hidden");
      activeView.classList.remove("hidden");
      renderActiveRoomHeader();
      renderRoom(true);
    }
  }

  function roomBadgeInfo(room) {
    if (room.has_pending) {
      var who = room.pending_source === "pickle" ? "피클AI" : "메타 뮤즈";
      return { cls: "badge-pending", text: "⏳ " + who + " 답변 대기" };
    }
    if (room.is_meeting) {
      if (room.status === "ended") {
        return { cls: "badge-meeting-done", text: "🤝 회의 완료 (" + room.max_turns + "턴)" };
      }
      return { cls: "badge-meeting-active", text: "🤝 회의 중 (" + (room.turn_index || 1) + "/" + room.max_turns + ")" };
    }
    return { cls: "badge-chat", text: "💬 1회 질문" };
  }

  function renderRoomList() {
    var container = $("rooms-container");
    if (!container) return;
    container.textContent = "";
    var rooms = state.rooms || [];
    if (!rooms.length) {
      var empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "아직 대화방이 없습니다. 위 '+ 새 주제 / 회의' 버튼을 눌러 시작해 보세요.";
      container.appendChild(empty);
      return;
    }

    rooms.forEach(function (room) {
      var card = document.createElement("div");
      card.className = "room-card";
      card.addEventListener("click", function () { openRoom(room.id); });

      var head = document.createElement("div");
      head.className = "room-card-head";

      var title = document.createElement("div");
      title.className = "room-card-topic";
      title.textContent = room.topic || "제목 없는 방";

      var bInfo = roomBadgeInfo(room);
      var badge = document.createElement("span");
      badge.className = "badge " + bInfo.cls;
      badge.textContent = bInfo.text;

      head.appendChild(title);
      head.appendChild(badge);
      card.appendChild(head);

      var snip = document.createElement("p");
      snip.className = "room-card-snippet";
      snip.textContent = room.snippet || "대화 내용이 없습니다.";
      card.appendChild(snip);

      var foot = document.createElement("div");
      foot.className = "room-card-foot";

      var spkName = room.last_speaker === "pickle" ? "피클AI" : (room.last_speaker === "user" ? "나" : "메타 뮤즈");
      var left = document.createElement("span");
      var spkSpan = document.createElement("span");
      spkSpan.className = "room-card-speaker";
      spkSpan.textContent = spkName;
      left.appendChild(spkSpan);
      left.appendChild(document.createTextNode(" · 메시지 " + (room.item_count || 1) + "건"));

      var right = document.createElement("span");
      right.textContent = timeLabel(room.last_activity_at);

      foot.appendChild(left);
      foot.appendChild(right);
      card.appendChild(foot);

      container.appendChild(card);
    });
  }

  function renderActiveRoomHeader() {
    var room = (state.rooms || []).find(function (r) { return r.id === state.activeRoomId; });
    var titleEl = $("active-room-title");
    var badgeEl = $("active-room-badge");
    var metaEl = $("active-room-meta");
    if (room) {
      titleEl.textContent = room.topic || "대화방";
      var bInfo = roomBadgeInfo(room);
      badgeEl.className = "badge " + bInfo.cls;
      badgeEl.textContent = bInfo.text;
      metaEl.textContent = "메시지 " + (room.item_count || 0) + "건";
    } else {
      titleEl.textContent = state.activeRoomId === "general" ? "자유 대화 (기본 방)" : "대화방";
      badgeEl.className = "badge badge-chat";
      badgeEl.textContent = "대화 중";
      metaEl.textContent = "";
    }

    var switcher = $("room-switcher-chips");
    if (switcher) {
      switcher.textContent = "";
      (state.rooms || []).slice(0, 8).forEach(function (r) {
        var chip = document.createElement("button");
        chip.type = "button";
        chip.className = "room-chip" + (r.id === state.activeRoomId ? " is-active" : "");
        chip.textContent = (r.has_pending ? "⏳ " : "") + (r.topic || "방");
        chip.addEventListener("click", function () { openRoom(r.id); });
        switcher.appendChild(chip);
      });
      var addChip = document.createElement("button");
      addChip.type = "button";
      addChip.className = "room-chip chip-add";
      addChip.textContent = "+ 새 주제";
      addChip.addEventListener("click", function () {
        closeRoom();
        openNewRoomCard();
      });
      switcher.appendChild(addChip);
    }
  }

  function openRoom(roomId) {
    state.activeRoomId = roomId;
    storageSet(KEY.activeRoom, roomId);
    state.compact = false;
    state.feed = [];
    syncTidyButtons();
    renderRoomView();
    refreshRoom();
  }

  function closeRoom() {
    state.activeRoomId = null;
    storageRemove(KEY.activeRoom);
    renderRoomView();
    refreshRoom();
  }

  function openNewRoomCard() {
    var card = $("new-room-card");
    if (!card) return;
    card.classList.remove("hidden");
    var input = $("new-room-input");
    if (input) input.focus();
  }

  function closeNewRoomCard() {
    var card = $("new-room-card");
    if (card) card.classList.add("hidden");
  }

  function applyNewRoomModeUI() {
    var isMeet = state.newRoomMode === "meeting";
    $("new-mode-meeting").classList.toggle("is-active", isMeet);
    $("new-mode-single").classList.toggle("is-active", !isMeet);
    $("new-turns-row").classList.toggle("hidden", !isMeet);
    $("new-target-row").classList.toggle("hidden", isMeet);

    var turnBtns = $("new-turns-row").querySelectorAll(".pill");
    turnBtns.forEach(function (btn) {
      btn.classList.toggle("is-active", Number(btn.dataset.turns) === state.newRoomTurns);
    });

    var targetBtns = $("new-target-row").querySelectorAll(".seg");
    targetBtns.forEach(function (btn) {
      btn.classList.toggle("is-active", btn.dataset.target === state.newRoomTarget);
    });

    $("new-room-hint").textContent = isMeet
      ? "뮤즈와 피클AI가 번갈아 " + state.newRoomTurns + "턴 회의를 진행합니다."
      : (state.newRoomTarget === "muse" ? "메타 뮤즈" : "피클AI") + "에게 새 방에서 질문합니다.";
  }

  function renderAttachmentChip(chipEl, att, onRemove) {
    if (!chipEl) return;
    chipEl.textContent = "";
    if (!att) {
      chipEl.classList.add("hidden");
      return;
    }
    chipEl.classList.remove("hidden");
    var label = document.createElement("span");
    label.textContent = "📄 " + att.filename + " (" + att.chars.toLocaleString() + "자" + (att.truncated ? ", 일부 생략" : "") + ")";
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "attach-remove";
    btn.textContent = "×";
    btn.title = "첨부 해제";
    btn.addEventListener("click", onRemove);
    chipEl.appendChild(label);
    chipEl.appendChild(btn);
  }

  function handleFilePick(file, which) {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      toast("파일 크기는 5MB 이하만 첨부할 수 있습니다.");
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      var dataUrl = String(reader.result || "");
      var idx = dataUrl.indexOf(",");
      var b64 = idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
      toast("문서 읽는 중…");
      api("/api/muse-chat/extract-text", {
        method: "POST",
        body: { filename: file.name, content_base64: b64 },
      })
        .then(function (res) {
          var att = { filename: res.filename, text: res.text, chars: res.chars, truncated: !!res.truncated };
          if (which === "new") {
            state.newRoomAttachment = att;
            renderAttachmentChip($("new-attach-chip"), att, function () {
              state.newRoomAttachment = null;
              $("new-room-file").value = "";
              renderAttachmentChip($("new-attach-chip"), null);
            });
          } else {
            state.roomAttachment = att;
            renderAttachmentChip($("room-attach-chip"), att, function () {
              state.roomAttachment = null;
              $("room-file").value = "";
              renderAttachmentChip($("room-attach-chip"), null);
            });
          }
          toast("문서 첨부 완료 (" + res.chars.toLocaleString() + "자)");
        })
        .catch(function (err) {
          toast("문서 읽기 실패: " + ((err && err.message) || "지원하지 않는 형식"));
        });
    };
    reader.readAsDataURL(file);
  }

  function composeWithAttachment(text, att) {
    if (!att || !att.text) return text;
    var header = "\n\n[첨부문서: " + att.filename + "]\n";
    var roomForDoc = Math.max(0, 50000 - text.length - header.length);
    var docText = att.text.length > roomForDoc ? att.text.slice(0, roomForDoc) : att.text;
    return text + header + docText;
  }

  function createNewRoom() {
    var input = $("new-room-input");
    var rawText = (input.value || "").trim();
    if (!rawText && !state.newRoomAttachment) return;
    if (state.busyRoom) return;
    var text = composeWithAttachment(rawText || "첨부한 문서를 확인해 주세요.", state.newRoomAttachment);
    var isMeet = state.newRoomMode === "meeting";
    var newId = isMeet ? null : ("chat_" + Math.random().toString(36).slice(2, 10));
    state.busyRoom = true;
    $("btn-create-room").disabled = true;

    api("/api/muse-chat/send", {
      method: "POST",
      body: {
        message: text,
        target: isMeet ? "muse" : state.newRoomTarget,
        meeting_turns: isMeet ? state.newRoomTurns : 1,
        meeting_id: newId,
        topic: (rawText || (state.newRoomAttachment && state.newRoomAttachment.filename) || "새 문서").slice(0, 42).replace(/\s+/g, " "),
      },
    })
      .then(function (data) {
        input.value = "";
        state.newRoomAttachment = null;
        if ($("new-room-file")) $("new-room-file").value = "";
        renderAttachmentChip($("new-attach-chip"), null);
        closeNewRoomCard();
        var createdId = (data.meeting && data.meeting.id) || data.meeting_id || (data.item && data.item.meeting_id) || "general";
        openRoom(createdId);
      })
      .catch(function (err) {
        if (err && err.code !== "unauthorized") toast("방을 열지 못했습니다: " + (err.message || err.code));
      })
      .then(function () {
        state.busyRoom = false;
        $("btn-create-room").disabled = false;
      });
  }

  function renderRoom(forceScroll) {
    var feed = $("room-feed");
    feed.textContent = "";
    var items = state.feed || [];
    if (!items.length) {
      var empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "아직 대화가 없습니다. 아래에서 첫 지시를 보내 보세요.";
      feed.appendChild(empty);
      updateRoomStatus();
      return;
    }

    var blocks = feedBlocks(items);
    var hiddenCount = 0;
    var start = 0;
    if (state.compact && blocks.length > COMPACT_KEEP) {
      start = blocks.length - COMPACT_KEEP;
      hiddenCount = start;
      var chip = document.createElement("button");
      chip.type = "button";
      chip.className = "compact-chip";
      chip.textContent = "이전 대화 " + hiddenCount + "개 접힘 · 펼치기";
      chip.addEventListener("click", function () {
        state.compact = false;
        syncTidyButtons();
        renderRoom();
      });
      feed.appendChild(chip);
    }

    blocks.slice(start).forEach(function (nodes) {
      nodes.forEach(function (node) { feed.appendChild(node); });
    });

    updateRoomStatus();
    scrollRoomToBottom(!!forceScroll);
    ackSeenInRoom(items);
  }

  var ackInFlight = false;

  // 채팅방에 이미 띄운 답변은 확인 처리해 저장소가 무한히 커지지 않게 한다.
  function ackSeenInRoom(items) {
    if (state.preview || !state.session || ackInFlight) return;
    var ids = [];
    items.forEach(function (item) {
      if (item.status === "done" && !item.acked) ids.push(item.id);
    });
    if (!ids.length) return;
    ackInFlight = true;
    api("/api/muse-chat/ack", { method: "POST", body: { ids: ids } })
      .then(function () {
        ids.forEach(function (id) {
          for (var i = 0; i < state.feed.length; i += 1) {
            if (state.feed[i].id === id) state.feed[i].acked = true;
          }
        });
      })
      .catch(function () { /* 다음 주기에 다시 */ })
      .then(function () { ackInFlight = false; });
  }

  function scrollRoomToBottom(force) {
    var feed = $("room-feed");
    if (!feed) return;
    var nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 160;
    if (!force && !nearBottom) return;
    var apply = function () { feed.scrollTop = feed.scrollHeight; };
    window.requestAnimationFrame(apply);
    setTimeout(apply, 80);
  }

  function updateRoomStatus() {
    var box = $("room-status");
    var pending = (state.feed || []).filter(function (item) { return item.status === "pending"; });
    if (!pending.length) {
      box.classList.add("hidden");
      return;
    }
    var first = pending[0];
    var speaker = speakerOf(first.source);
    var meetingPart = first.meeting_id && first.turn_index ? " · 회의 " + first.turn_index + "/" + first.max_turns : "";
    $("room-status-text").textContent = "다음 답변을 기다려요 · " + speaker.name + meetingPart;
    box.classList.remove("hidden");
  }

  function refreshRoom() {
    if (!state.session || state.preview) return;
    api("/api/agent-chat/rooms?limit=50")
      .then(function (data) {
        state.rooms = data.rooms || [];
        if (state.tab === "room") {
          if (!state.activeRoomId) renderRoomList();
          else renderActiveRoomHeader();
        }
      })
      .catch(function () { /* 무시 */ });

    if (!state.activeRoomId) return;
    var url = "/api/agent-chat/feed?limit=120&meeting_id=" + encodeURIComponent(state.activeRoomId);
    api(url)
      .then(function (data) {
        var firstLoad = !state.feed.length;
        state.feed = data.items || [];
        if (state.tab === "room" && state.activeRoomId) renderRoom(firstLoad);
        else updateRoomStatus();
      })
      .catch(function () { /* 다음 주기에 다시 */ });
  }

  function sendRoom(event) {
    if (event) event.preventDefault();
    var input = $("room-input");
    var rawText = (input.value || "").trim();
    if (!rawText && !state.roomAttachment) return;
    if (state.busyRoom) return;
    var text = composeWithAttachment(rawText || "첨부한 문서를 확인해 주세요.", state.roomAttachment);
    var isMeeting = state.mode === "meeting";
    var roomObj = (state.rooms || []).find(function (r) { return r.id === state.activeRoomId; });
    var roomTopic = roomObj ? roomObj.topic : null;
    var targetRoomId = state.activeRoomId === "general" ? null : state.activeRoomId;

    state.busyRoom = true;
    $("room-send").disabled = true;
    api("/api/muse-chat/send", {
      method: "POST",
      body: {
        message: text,
        target: "muse",
        meeting_turns: isMeeting ? state.turns : 1,
        meeting_id: targetRoomId,
        topic: roomTopic,
      },
    })
      .then(function (data) {
        input.value = "";
        state.roomAttachment = null;
        if ($("room-file")) $("room-file").value = "";
        renderAttachmentChip($("room-attach-chip"), null);
        if (data.item) {
          state.feed.push(data.item);
          renderRoom(true);
        }
        refreshRoom();
      })
      .catch(function (err) {
        if (err && err.code !== "unauthorized") toast("보내지 못했습니다: " + (err.message || err.code));
      })
      .then(function () {
        state.busyRoom = false;
        $("room-send").disabled = false;
      });
  }

  function syncTidyButtons() {
    $("room-undo").disabled = !state.compact;
  }

  function tidyRoom() {
    state.compact = true;
    syncTidyButtons();
    renderRoom();
  }

  function undoRoom() {
    state.compact = false;
    syncTidyButtons();
    renderRoom();
  }

  // ---------- 답변 방식(1회 질문 / 자동 회의) ----------
  function applyModeUI() {
    var isMeeting = state.mode === "meeting";
    var single = $("mode-single");
    var meeting = $("mode-meeting");
    single.classList.toggle("is-active", !isMeeting);
    meeting.classList.toggle("is-active", isMeeting);
    single.setAttribute("aria-pressed", String(!isMeeting));
    meeting.setAttribute("aria-pressed", String(isMeeting));
    $("turns-row").classList.toggle("hidden", !isMeeting);

    var pills = document.querySelectorAll("#turns-row .pill");
    Array.prototype.forEach.call(pills, function (pill) {
      var on = Number(pill.dataset.turns) === state.turns;
      pill.classList.toggle("is-active", on);
      pill.setAttribute("aria-pressed", String(on));
    });

    var n = state.turns;
    if (isMeeting) {
      $("room-input").placeholder = n + "턴 회의 주제를 입력하세요.";
      $("room-hint").textContent = "🤝 자동 회의 " + n + "턴 · 뮤즈 → 피클 → … " + n + "번 이어지고 마지막 답변으로 끝납니다.";
      $("room-mode-note").textContent = "자동 회의 " + n + "턴 · 28초마다 피드를 맞춥니다.";
      $("room-send").textContent = n + "턴 회의 시작";
    } else {
      $("room-input").placeholder = "메타 뮤즈에게 한 번 질문";
      $("room-hint").textContent = "1회 질문 · 메타 뮤즈가 답하면 끝납니다. 회의는 4·6·8턴 중에 고르세요 (기본 4턴).";
      $("room-mode-note").textContent = "28초마다 피드를 맞춥니다.";
      $("room-send").textContent = "보내기";
    }
  }

  function setMode(mode) {
    state.mode = mode === "meeting" ? "meeting" : "single";
    storageSet(KEY.mode, state.mode);
    applyModeUI();
  }

  function setTurns(turns) {
    var n = Number(turns);
    if (ALLOWED_TURNS.indexOf(n) === -1) n = 4;
    state.turns = n;
    storageSet(KEY.turns, String(n));
    applyModeUI();
  }

  // ---------- 폴링 ----------
  function stopTimers() {
    if (state.deskTimer) { clearInterval(state.deskTimer); state.deskTimer = null; }
    if (state.roomTimer) { clearInterval(state.roomTimer); state.roomTimer = null; }
  }

  function startTimers() {
    stopTimers();
    if (state.preview) return;
    state.deskTimer = setInterval(function () {
      if (document.visibilityState === "visible") refreshDesk();
    }, POLL.desk);
    state.roomTimer = setInterval(function () {
      if (document.visibilityState === "visible") refreshRoom();
    }, POLL.room);
  }

  // ---------- 샘플 미리보기 (?preview=1) : 서버·로그인 없이 화면만 확인 ----------
  function sampleFeed() {
    var now = Date.now();
    var iso = function (minAgo) { return new Date(now - minAgo * 60000).toISOString(); };
    var topic = "12월 18일 양양 가족 여행 준비 회의";
    var blank = { topic: null, turn_index: null, max_turns: null, turns_left: null, meeting_id: null };
    return [
      {
        id: "sample-single", message: "내일 아침 출근길에 우산 챙길까?", source: "web", status: "done",
        reply: "오전 7~9시 강수 확률 60%, 5mm 안팎입니다. 우산을 챙기세요. 16시 이후에는 비 소식이 없습니다.",
        created_at: iso(58), replied_at: iso(57), acked: true,
        topic: null, turn_index: null, max_turns: null, turns_left: null, meeting_id: null,
      },
      {
        id: "sample-m1", source: "agent-room", status: "done",
        message: "[자동 회의 1/4] " + topic + "\n\n[진행] 1/4 · 남은 턴 3\n[사용자 지시]\n" + topic,
        reply: "먼저 숙소 위치와 이동 시간을 확정하는 게 좋겠습니다. 죽도해변까지 차로 10분 안쪽인 곳으로 후보를 3곳 줄였습니다.",
        created_at: iso(34), replied_at: iso(33), acked: false,
        topic: topic, turn_index: 1, max_turns: 4, turns_left: 3, meeting_id: "sample-meeting",
      },
      {
        id: "sample-m2", source: "pickle", status: "done",
        message: "[자동 회의 2/4] " + topic + "\n\n[직전 답변 · 메타 뮤즈]\n\"\"\"\n숙소 후보 3곳\n\"\"\"\n[진행] 2/4 · 남은 턴 2",
        reply: "후보 중 B 숙소는 주차장이 좁고 계단이 있어 20개월 아기 짐이 많으면 불편합니다. A 숙소를 추천하고, 저녁 식당은 회를 뺀 곳으로 두 곳 남겨 두었습니다.",
        created_at: iso(22), replied_at: iso(21), acked: false,
        topic: topic, turn_index: 2, max_turns: 4, turns_left: 2, meeting_id: "sample-meeting",
      },
      {
        id: "sample-m3", source: "agent-room", status: "pending",
        message: "[자동 회의 3/4] " + topic + "\n\n[직전 답변 · 피클AI]\n\"\"\"\nA 숙소 추천\n\"\"\"\n[진행] 3/4 · 남은 턴 1",
        reply: null, created_at: iso(3), replied_at: null, acked: false,
        topic: topic, turn_index: 3, max_turns: 4, turns_left: 1, meeting_id: "sample-meeting",
      },
    ].map(function (item) { return Object.assign({}, blank, item); });
  }

  function sampleDesk() {
    var now = Date.now();
    var iso = function (minAgo) { return new Date(now - minAgo * 60000).toISOString(); };
    return [
      {
        id: "sample-desk-1", message: "딸이 20개월인데 이번 주말에 갈 만한 실내 장소 있을까?", source: "web",
        status: "done", reply: "수원 지역 실내 후보 3곳을 정리했습니다. 오전 10시 개장에 맞춰 가면 대기가 짧습니다.",
        created_at: iso(70), replied_at: iso(68), meeting_id: null,
      },
      {
        id: "sample-desk-2", message: "양양에서 12월 18일 저녁에 영업하는 식당을 두 곳만 추려 줘.", source: "pickle",
        status: "pending", reply: null, created_at: iso(4), replied_at: null, meeting_id: null,
      },
    ];
  }

  function enterPreview(params) {
    state.preview = true;
    state.session = null;
    state.feed = sampleFeed();
    state.deskItems = sampleDesk();
    state.rooms = [
      {
        id: "sample-meeting",
        topic: "양양 가족 여행 1일차 저녁 식당 결정",
        is_meeting: true,
        max_turns: 4,
        turn_index: 3,
        turns_left: 1,
        status: "pending",
        has_pending: true,
        pending_source: "agent-room",
        item_count: 3,
        last_activity_at: new Date().toISOString(),
        last_speaker: "pickle",
        snippet: "해변밥집(아기의자·온돌) 우선 추천, 18시 이전 도착 권장",
      },
    ];
    state.activeRoomId = params.get("room") || null;
    if (params.get("tab") === "room") state.tab = "room";
    if (params.get("turns")) setTurns(Number(params.get("turns")));
    if (params.get("mode") === "meeting") state.mode = "meeting";

    $("login-screen").classList.add("hidden");
    $("app-screen").classList.remove("hidden");
    $("whoami").textContent = "샘플 화면 · 실제 데이터 아님";
    var banner = document.createElement("div");
    banner.className = "preview-banner";
    banner.textContent = "샘플 미리보기 · 로그인·서버 연결 없이 화면만 보는 모드입니다";
    $("app-screen").insertBefore(banner, $("app-screen").firstChild);
    switchTab(state.tab, true);
    renderDesk();
    renderRoom(true);
    applyModeUI();
  }

  // ---------- 초기화 ----------
  function wireEvents() {
    $("tab-btn-desk").addEventListener("click", function () { switchTab("desk"); });
    $("tab-btn-room").addEventListener("click", function () { switchTab("room"); });

    $("desk-form").addEventListener("submit", sendDesk);
    $("desk-target").addEventListener("click", function (event) {
      var btn = event.target.closest(".seg");
      if (!btn || !btn.dataset.target) return;
      state.deskTarget = btn.dataset.target;
      deskTargetUI();
    });

    $("room-form").addEventListener("submit", sendRoom);
    $("room-input").addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        sendRoom();
      }
    });
    $("desk-input").addEventListener("keydown", function (event) {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        sendDesk();
      }
    });

    $("mode-single").addEventListener("click", function () { setMode("single"); });
    $("mode-meeting").addEventListener("click", function () { setMode("meeting"); });
    $("turns-row").addEventListener("click", function (event) {
      var pill = event.target.closest(".pill");
      if (!pill) return;
      setTurns(pill.dataset.turns);
    });

    $("room-tidy").addEventListener("click", tidyRoom);
    $("room-undo").addEventListener("click", undoRoom);

    $("btn-open-new-room").addEventListener("click", openNewRoomCard);
    $("btn-close-new-room").addEventListener("click", closeNewRoomCard);
    $("btn-new-attach").addEventListener("click", function () { $("new-room-file").click(); });
    $("new-room-file").addEventListener("change", function (e) { handleFilePick(e.target.files[0], "new"); });
    $("btn-room-attach").addEventListener("click", function () { $("room-file").click(); });
    $("room-file").addEventListener("change", function (e) { handleFilePick(e.target.files[0], "room"); });
    $("btn-back-to-rooms").addEventListener("click", closeRoom);
    $("btn-create-room").addEventListener("click", createNewRoom);
    $("new-mode-meeting").addEventListener("click", function () {
      state.newRoomMode = "meeting";
      applyNewRoomModeUI();
    });
    $("new-mode-single").addEventListener("click", function () {
      state.newRoomMode = "single";
      applyNewRoomModeUI();
    });
    $("new-turns-row").addEventListener("click", function (event) {
      var pill = event.target.closest(".pill");
      if (!pill) return;
      state.newRoomTurns = Number(pill.dataset.turns) || 4;
      applyNewRoomModeUI();
    });
    $("new-target-row").addEventListener("click", function (event) {
      var seg = event.target.closest(".seg");
      if (!seg || !seg.dataset.target) return;
      state.newRoomTarget = seg.dataset.target;
      applyNewRoomModeUI();
    });

    $("logout-button").addEventListener("click", function () {
      clearSession();
      showLogin("");
    });

    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "visible" || !state.session) return;
      if (state.tab === "desk") refreshDesk(); else refreshRoom();
    });
  }

  function init() {
    state.session = loadSession();
    var savedTab = storageGet(KEY.tab);
    state.tab = savedTab === "room" ? "room" : "desk";
    var savedMode = storageGet(KEY.mode);
    state.mode = savedMode === "meeting" ? "meeting" : "single";
    var savedTurns = Number(storageGet(KEY.turns));
    state.turns = ALLOWED_TURNS.indexOf(savedTurns) === -1 ? 4 : savedTurns;
    var savedRoom = storageGet(KEY.activeRoom);
    state.activeRoomId = savedRoom || null;

    wireEvents();
    deskTargetUI();
    applyModeUI();
    applyNewRoomModeUI();
    syncTidyButtons();
    renderRoomView();

    var params = new URLSearchParams(window.location.search);
    if (params.get("tab") === "room") state.tab = "room";
    if (params.has("preview")) {
      enterPreview(params);
      return;
    }
    if (!CONFIG.RELAY_URL) {
      setLoginStatus("config.js 의 RELAY_URL 이 비어 있습니다. 값을 채운 뒤 새로고침하세요.", true);
    }

    if (state.session) showApp();
    else showLogin("");

    tryInitGoogle();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
