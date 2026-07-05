const API = "";
let token = localStorage.getItem("tz_crm_token") || "";
let activeConv = null;
let pollTimer = null;

// Канбан — глобальні змінні оголошені тут, щоб loadKanban() в showApp() не падав з TDZ
let draggedCard = null;
let draggedOrderId = null;
let activeKanbanTab = "conversations";

// ===== NOTIFICATIONS state =====
let notifMuted = localStorage.getItem("tz_notif_muted") === "1";
let lastSeenMsgAt = null;   // ISO-час останнього побаченого вхідного повідомлення
let lastSeenOrderIds = null; // Set відомих id заявок зі статусом "new"

// ===== LOGIN =====
const loginScreen = document.getElementById("loginScreen");
const appScreen = document.getElementById("appScreen");

if(token) showApp(); else showLogin();

document.getElementById("loginForm").addEventListener("submit", async e => {
  e.preventDefault();
  const login = document.getElementById("loginLogin").value.trim();
  const pwd = document.getElementById("loginPassword").value;
  const errEl = document.getElementById("loginError");
  errEl.textContent = "";
  try {
    const res = await apiFetch("/api/login", "POST", {login, password: pwd}, false);
    if(!res.ok) throw new Error("bad");
    const d = await res.json();
    token = d.token;
    localStorage.setItem("tz_crm_token", token);
    localStorage.setItem("tz_crm_operator_name", d.operator_name || "");
    showApp();
  } catch { errEl.textContent = "Невірний логін або пароль"; }
});

document.getElementById("logoutBtn").addEventListener("click", () => {
  localStorage.removeItem("tz_crm_token");
  localStorage.removeItem("tz_crm_operator_name");
  token = ""; showLogin();
});

function showApp(){
  loginScreen.hidden = true;
  appScreen.hidden = false;
  const opName = localStorage.getItem("tz_crm_operator_name");
  document.getElementById("sidebarOperator").textContent = opName ? `Ви: ${opName}` : "";
  if("Notification" in window && Notification.permission === "default") Notification.requestPermission();
  updateMuteBtn();
  loadDashboard();
  loadInbox();
  checkNewOrders();
  loadOrders();
  loadPublications();
  loadReports();
  checkAiStatus();
  startPolling();
  loadKanban();
}
function showLogin(){ appScreen.hidden = true; loginScreen.hidden = false; stopPolling(); }

async function apiFetch(path, method = "GET", body = null, auth = true){
  const headers = {"Content-Type": "application/json"};
  if(auth) headers["Authorization"] = "Bearer " + token;
  const opts = {method, headers};
  if(body) opts.body = JSON.stringify(body);
  const res = await fetch(API + path, opts);
  if(res.status === 401){ localStorage.removeItem("tz_crm_token"); token = ""; showLogin(); }
  return res;
}

// ===== SIDEBAR NAV =====
const SECTION_LOADERS = {
  dashboard: () => loadDashboard(),
  inbox: () => loadInbox(),
  orders: () => loadOrders(),
  publish: () => loadPublications(),
  reports: () => loadReports(),
  kanban: () => loadKanban(),
  customers: () => loadCustomers(),
  settings: () => { checkAiStatus(); loadOperators(); loadKnowledge(); },
};

document.querySelectorAll(".nav-item[data-section]").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav-item").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    const sec = btn.dataset.section;
    document.querySelectorAll(".section").forEach(s => s.hidden = true);
    document.getElementById(sec + "Section").hidden = false;
    if(SECTION_LOADERS[sec]) SECTION_LOADERS[sec]();
  });
});

// ===== INBOX =====
const CH_LABELS = {telegram:"Telegram",viber:"Viber",whatsapp:"WhatsApp",instagram:"Instagram","website-chat":"Чат",phone:"Телефон"};
const STATUS_PILLS = {
  ai: '<span class="status-pill pill-ai">AI</span>',
  human: '<span class="status-pill pill-human">Людина</span>',
  sales: '<span class="status-pill pill-sales">Продажі</span>',
  done: '<span class="status-pill pill-done">Завершено</span>',
};

document.getElementById("refreshInbox").addEventListener("click", loadInbox);
document.getElementById("convStatusFilter").addEventListener("change", loadInbox);

async function loadInbox(){
  const filter = document.getElementById("convStatusFilter").value;
  const url = filter ? `/api/conversations?status=${filter}` : "/api/conversations";
  const res = await apiFetch(url);
  if(!res.ok) return;
  const convs = await res.json();
  renderConvList(convs);
  const unread = convs.filter(c => c.unread).length;
  const badge = document.getElementById("inboxBadge");
  badge.hidden = unread === 0;
  badge.textContent = unread;
  checkNewMessages(convs);
}

// ===== NOTIFICATIONS =====
function checkNewMessages(convs){
  const unreadConvs = convs.filter(c => c.unread);
  const newestAt = unreadConvs.reduce((max, c) => !max || c.last_at > max ? c.last_at : max, null);
  if(lastSeenMsgAt === null){ lastSeenMsgAt = newestAt || ""; return; } // перше завантаження — без сповіщень
  const fresh = unreadConvs.filter(c => c.last_at > lastSeenMsgAt);
  if(fresh.length){
    const c = fresh[0];
    notify(`Нове повідомлення: ${c.customer_name || "Клієнт"}`, c.last_message, () => {
      document.querySelector('[data-section="inbox"]').click();
      openConv(c.channel, c.external_id);
    });
  }
  if(newestAt && newestAt > lastSeenMsgAt) lastSeenMsgAt = newestAt;
}

async function checkNewOrders(){
  const res = await apiFetch("/api/orders?status=new");
  if(!res.ok) return;
  const orders = await res.json();
  const badge = document.getElementById("ordersBadge");
  badge.hidden = orders.length === 0;
  badge.textContent = orders.length;

  const ids = new Set(orders.map(o => o.id));
  if(lastSeenOrderIds === null){ lastSeenOrderIds = ids; return; } // перше завантаження — без сповіщень
  const fresh = orders.filter(o => !lastSeenOrderIds.has(o.id));
  if(fresh.length){
    const o = fresh[0];
    notify(`Нова заявка №${o.id}`, `${o.name || "Без імені"} · ${o.total} ₴`, () => {
      document.querySelector('[data-section="orders"]').click();
    });
  }
  lastSeenOrderIds = ids;
}

function notify(title, body, onClick){
  if(notifMuted) return;
  playNotifSound();
  if("Notification" in window && Notification.permission === "granted"){
    const n = new Notification(title, {body});
    n.onclick = () => { window.focus(); onClick && onClick(); n.close(); };
  }
}

function playNotifSound(){
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain); gain.connect(ctx.destination);
    osc.type = "sine"; osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    osc.start(); osc.stop(ctx.currentTime + 0.35);
  } catch {}
}

function updateMuteBtn(){
  const btn = document.getElementById("muteToggle");
  btn.classList.toggle("muted", notifMuted);
  btn.title = notifMuted ? "Звук вимкнено (натисніть щоб увімкнути)" : "Звук увімкнено (натисніть щоб вимкнути)";
}

document.getElementById("muteToggle").addEventListener("click", () => {
  notifMuted = !notifMuted;
  localStorage.setItem("tz_notif_muted", notifMuted ? "1" : "0");
  updateMuteBtn();
});

function renderConvList(convs){
  const list = document.getElementById("convList");
  const empty = document.getElementById("convEmpty");
  if(!convs.length){ list.innerHTML = ""; empty.hidden = false; return; }
  empty.hidden = true;
  list.innerHTML = convs.map(c => {
    const isActive = activeConv && activeConv.channel === c.channel && activeConv.external_id === c.external_id;
    return `<li class="conv-item ${isActive?"active":""} ${c.unread?"unread":""}" data-ch="${c.channel}" data-eid="${esc(c.external_id)}">
      <div class="conv-item-top">
        <span class="conv-name">${esc(c.customer_name)||"Без імені"}</span>
        ${STATUS_PILLS[c.status]||""}
      </div>
      <p class="conv-preview">${esc(c.last_message)}</p>
      <div class="conv-meta">
        <span class="conv-time">${fmtTime(c.last_at)}</span>
        <span class="channel-pill-small">${CH_LABELS[c.channel]||c.channel}</span>
        ${c.assigned_to ? `<span class="channel-pill-small">👤 ${esc(c.assigned_to)}</span>` : ""}
        ${c.quality_score ? `<span class="status-pill" style="background:#f3e5f5;color:#4a148c">★${c.quality_score}</span>` : ""}
      </div>
    </li>`;
  }).join("");
  list.querySelectorAll(".conv-item").forEach(el => {
    el.addEventListener("click", () => openConv(el.dataset.ch, el.dataset.eid));
  });
}

async function openConv(channel, external_id){
  activeConv = {channel, external_id};
  await loadThread();
  loadInbox();
}

async function loadThread(){
  if(!activeConv) return;
  const {channel, external_id} = activeConv;
  const [msgRes, stateRes] = await Promise.all([
    apiFetch(`/api/conversations/${channel}/${encodeURIComponent(external_id)}`),
    apiFetch(`/api/conversations/${channel}/${encodeURIComponent(external_id)}/state`),
  ]);
  if(!msgRes.ok) return;
  const messages = await msgRes.json();
  const state = stateRes.ok ? await stateRes.json() : {status:"ai", ai_enabled: true};
  renderThread(messages, state);
}

function renderThread(messages, state){
  const panel = document.getElementById("threadPanel");
  const lastIn = messages.filter(m => m.direction==="in").pop();
  const name = lastIn?.customer_name || "Клієнт";
  const aiIcon = state.ai_enabled ? "🤖 AI увімкнено" : "🤖 AI вимкнено";
  const aiClass = state.ai_enabled ? "ai-on" : "ai-off";

  panel.innerHTML = `
    <div class="thread-head">
      <span class="thread-customer">${esc(name)}</span>
      <div class="thread-actions">
        <span class="ai-toggle ${aiClass}" id="aiToggle" style="cursor:pointer" title="Натисніть щоб перемкнути AI">${aiIcon}</span>
        ${state.status !== "done" ? `
        <div class="escalation-btns">
          ${state.status !== "human" ? `<button class="esc-btn esc-human" onclick="escalate('human')">→ Людині</button>` : ""}
          ${state.status !== "sales" ? `<button class="esc-btn esc-sales" onclick="escalate('sales')">→ Продажі</button>` : ""}
          <button class="esc-btn esc-done" onclick="escalate('done')">✓ Завершити</button>
        </div>` : '<span class="status-pill pill-done">Завершено</span>'}
      </div>
    </div>
    <div class="thread-messages" id="threadMessages">
      ${messages.map(m => bubbleHtml(m)).join("")}
    </div>
    ${state.status !== "done" ? `
    <div class="reply-area">
      <textarea id="replyText" rows="2" placeholder="Ваша відповідь..." onkeydown="replyKeydown(event)"></textarea>
      <button class="btn btn-primary" onclick="sendReply()">Надіслати</button>
    </div>
    <p id="replyErr" class="error" style="padding:0 20px 12px"></p>` : ""}
  `;

  const msgs = document.getElementById("threadMessages");
  if(msgs) msgs.scrollTop = msgs.scrollHeight;

  document.getElementById("aiToggle")?.addEventListener("click", toggleAI);
}

function bubbleHtml(m){
  if(m.sender === "system") return `<div class="bubble bubble-out-system">${esc(m.body)}<span class="bubble-time">${fmtTime(m.created_at)}</span></div>`;
  const dirClass = m.direction === "in" ? "bubble-in" : (m.sender === "ai" ? "bubble-out-ai" : "bubble-out-human");
  const senderLabel = m.direction === "out" ? (m.sender === "ai" ? "AI оператор" : m.sender === "human" ? (m.operator_name || "Оператор") : "Бот") : "";
  return `<div class="bubble ${dirClass}">
    ${senderLabel ? `<div class="bubble-sender">${senderLabel}</div>` : ""}
    ${esc(m.body)}
    <span class="bubble-time">${fmtTime(m.created_at)}</span>
  </div>`;
}

function replyKeydown(e){ if(e.key === "Enter" && (e.ctrlKey || e.metaKey)) sendReply(); }

async function sendReply(){
  if(!activeConv) return;
  const textEl = document.getElementById("replyText");
  const errEl = document.getElementById("replyErr");
  const text = textEl?.value.trim();
  if(!text) return;
  errEl.textContent = "";
  const {channel, external_id} = activeConv;
  const res = await apiFetch(`/api/conversations/${channel}/${encodeURIComponent(external_id)}/reply`, "POST", {text});
  if(res.ok){ textEl.value = ""; await loadThread(); } else { errEl.textContent = "Помилка надсилання"; }
}

async function escalate(to){
  if(!activeConv) return;
  const {channel, external_id} = activeConv;
  await apiFetch(`/api/conversations/${channel}/${encodeURIComponent(external_id)}/escalate`, "POST", {to});
  await loadThread();
  loadInbox();
  if(to === "done") setTimeout(loadReports, 3000);
}

async function toggleAI(){
  if(!activeConv) return;
  const {channel, external_id} = activeConv;
  await apiFetch(`/api/conversations/${channel}/${encodeURIComponent(external_id)}/toggle-ai`, "POST", {});
  await loadThread();
}

// ===== ORDERS =====
const ORD_STATUS = {new:"Нова",confirmed:"Підтверджена",cooking:"Готується",delivering:"В дорозі",done:"Виконана",cancelled:"Скасована"};
document.getElementById("refreshOrders").addEventListener("click", loadOrders);
document.getElementById("filterStatus").addEventListener("change", loadOrders);

async function loadOrders(){
  const st = document.getElementById("filterStatus").value;
  const url = st ? `/api/orders?status=${st}` : "/api/orders";
  const res = await apiFetch(url);
  if(!res.ok) return;
  const orders = await res.json();
  const body = document.getElementById("ordersBody");
  const empty = document.getElementById("ordersEmpty");
  if(!orders.length){ body.innerHTML = ""; empty.hidden = false; return; }
  empty.hidden = true;
  body.innerHTML = orders.map(o => `<tr>
    <td>${o.id}</td><td>${esc(o.name)||"—"}</td><td>${esc(o.phone)||"—"}</td>
    <td>${esc(o.address)||"—"}</td>
    <td>${(o.items||[]).map(i=>`${esc(i.name)} ×${i.qty}`).join(", ")||"—"}</td>
    <td>${o.total} ₴</td><td>${fmtTime(o.created_at)}</td>
    <td><select class="status-select" data-id="${o.id}" onchange="changeOrderStatus(this)">
      ${Object.entries(ORD_STATUS).map(([v,l])=>`<option value="${v}" ${v===o.status?"selected":""}>${l}</option>`).join("")}
    </select></td>
  </tr>`).join("");
}

async function changeOrderStatus(sel){
  await apiFetch(`/api/orders/${sel.dataset.id}`, "PATCH", {status: sel.value});
  // Якщо канбан відкритий — оновлюємо і його
  const activeSection = document.querySelector(".nav-item.active")?.dataset?.section;
  if(activeSection === "kanban" && activeKanbanTab === "orders") loadKanban();
}

// ===== PUBLISH =====
document.getElementById("publishBtn").addEventListener("click", async () => {
  const text = document.getElementById("pubText").value.trim();
  const image_url = document.getElementById("pubImage").value.trim() || null;
  const channels = [...document.querySelectorAll(".channel-checks input:checked")].map(c=>c.value);
  const statusEl = document.getElementById("pubStatus");
  statusEl.textContent = ""; statusEl.className = "form-status";
  if(!text){ statusEl.textContent = "Введіть текст"; statusEl.classList.add("err"); return; }
  if(!channels.length){ statusEl.textContent = "Оберіть хоча б один канал"; statusEl.classList.add("err"); return; }
  document.getElementById("publishBtn").disabled = true;
  const res = await apiFetch("/api/publications", "POST", {channels, text, image_url});
  document.getElementById("publishBtn").disabled = false;
  if(res.ok){
    const pub = await res.json();
    const allOk = Object.values(pub.results||{}).every(r=>r.ok);
    statusEl.textContent = allOk ? "Опубліковано!" : "Частково опубліковано (перевірте результати)";
    statusEl.classList.add(allOk ? "ok" : "err");
    document.getElementById("pubText").value = "";
    loadPublications();
  } else { statusEl.textContent = "Помилка публікації"; statusEl.classList.add("err"); }
});

async function loadPublications(){
  const res = await apiFetch("/api/publications");
  if(!res.ok) return;
  const pubs = await res.json();
  const list = document.getElementById("pubList");
  list.innerHTML = pubs.slice(0,10).map(p => {
    const allOk = Object.values(p.results||{}).every(r=>r.ok);
    return `<li class="pub-item">
      <div class="pub-item-top">
        <span>${p.channels.join(", ")}</span>
        <span class="${allOk?"pub-status-ok":"pub-status-partial"}">${allOk?"Опубліковано":"Частково"}</span>
      </div>
      <div style="font-size:13px;color:rgba(34,27,20,.7)">${esc(p.text.slice(0,80))}${p.text.length>80?"...":""}</div>
    </li>`;
  }).join("") || "<li style='font-size:13px;color:rgba(34,27,20,.5)'>Публікацій ще немає</li>";
}

// ===== REPORTS =====
document.getElementById("refreshReports").addEventListener("click", loadReports);

async function loadReports(){
  const res = await apiFetch("/api/reports/operator-stats");
  if(!res.ok) return;
  const data = await res.json();
  renderReports(data);
}

function renderReports(data){
  const container = document.getElementById("reportsList");
  const empty = document.getElementById("reportsEmpty");

  if(!data.total){
    container.innerHTML = "";
    empty.hidden = false;
    empty.innerHTML = `Звітів ще немає.<br><br>
      <span style="font-size:13px">Щоб отримати звіт:<br>
      1. Відповідайте клієнту вручну в розділі <b>Повідомлення</b><br>
      2. Натисніть <b>✓ Завершити</b> в розмові<br>
      3. AI проаналізує тільки ваші повідомлення (не AI-відповіді)<br>
      4. Звіт з'явиться тут через кілька секунд</span>`;
    return;
  }
  empty.hidden = true;

  const trendIcon = t => t==="up" ? "↑" : t==="down" ? "↓" : "→";
  const trendColor = t => t==="up" ? "var(--text-success)" : t==="down" ? "var(--text-danger)" : "var(--text-muted)";
  const scoreColor = s => s>=8 ? "#27500A" : s>=5 ? "#633806" : "#791F1F";
  const scoreBg = s => s>=8 ? "#EAF3DE" : s>=5 ? "#FAEEDA" : "#FCEBEB";
  const ratingBar = (val) => val == null ? "—" : `
    <div style="display:flex;align-items:center;gap:6px">
      <div style="flex:1;height:4px;background:var(--border);border-radius:2px">
        <div style="width:${val*10}%;height:100%;background:${val>=7?'#639922':val>=5?'#BA7517':'#E24B4A'};border-radius:2px"></div>
      </div>
      <span style="font-size:11px;font-family:var(--font-mono);color:var(--text-muted)">${val}/10</span>
    </div>`;

  // Зведений дашборд
  const overallTrend = data.trend;
  const topFixes = data.top_improvements?.length
    ? `<div style="margin-top:12px">
        <div style="font-size:11px;font-weight:500;color:var(--text-muted);text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px">Найчастіші поради</div>
        ${data.top_improvements.map(t=>`<div style="font-size:12px;color:var(--text-secondary);padding:3px 0;border-bottom:0.5px solid var(--border)">• ${esc(t)}</div>`).join("")}
       </div>` : "";

  // Мінікрафік балів
  const sparkW = 220, sparkH = 40;
  let sparkSvg;
  if(data.scores.length === 1){
    const s = data.scores[0];
    const y = sparkH - (s / 10) * sparkH;
    sparkSvg = `<svg width="100%" height="${sparkH}" viewBox="0 0 ${sparkW} ${sparkH}">
      <circle cx="${sparkW/2}" cy="${y}" r="5" fill="${scoreBg(s)}" stroke="${scoreColor(s)}" stroke-width="2"/>
      <text x="${sparkW/2}" y="${y - 10}" text-anchor="middle" font-size="11" fill="${scoreColor(s)}" font-family="monospace">${s}/10</text>
    </svg>`;
  } else {
    const pts = data.scores.map((s,i)=>{
      const x = (i/(data.scores.length-1))*sparkW;
      const y = sparkH - (s/10)*sparkH;
      return `${x},${y}`;
    }).join(" ");
    sparkSvg = `<svg width="100%" height="${sparkH}" viewBox="0 0 ${sparkW} ${sparkH}" preserveAspectRatio="none">
      <polyline points="${pts}" fill="none" stroke="#378ADD" stroke-width="2" stroke-linejoin="round"/>
      ${data.scores.map((s,i)=>{
        const x = (i/(data.scores.length-1))*sparkW;
        const y = sparkH - (s/10)*sparkH;
        return `<circle cx="${x}" cy="${y}" r="3" fill="${scoreBg(s)}" stroke="${scoreColor(s)}" stroke-width="1.5"/>`;
      }).join("")}
    </svg>`;
  }
  const dashboard = `
    <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:16px">
      <div style="background:var(--surface-1);border-radius:var(--radius);padding:14px">
        <div style="font-size:22px;font-weight:500;color:var(--text-primary)">${data.avg}</div>
        <div style="font-size:12px;color:var(--text-muted);margin-top:4px">Середній бал</div>
      </div>
      <div style="background:var(--surface-1);border-radius:var(--radius);padding:14px">
        <div style="font-size:22px;font-weight:500;color:${trendColor(overallTrend)}">${trendIcon(overallTrend)}</div>
        <div style="font-size:12px;color:var(--text-muted);margin-top:4px">Загальний тренд</div>
      </div>
      <div style="background:var(--surface-1);border-radius:var(--radius);padding:14px">
        <div style="font-size:22px;font-weight:500;color:#27500A">${data.best}</div>
        <div style="font-size:12px;color:var(--text-muted);margin-top:4px">Найкращий бал</div>
      </div>
      <div style="background:var(--surface-1);border-radius:var(--radius);padding:14px">
        <div style="font-size:22px;font-weight:500;color:var(--text-primary)">${data.total}</div>
        <div style="font-size:12px;color:var(--text-muted);margin-top:4px">Розмов проаналізовано</div>
      </div>
    </div>

    <div style="display:grid;grid-template-columns:1fr 220px;gap:16px;margin-bottom:20px;align-items:start">
      <div style="background:var(--surface-1);border-radius:var(--radius);padding:14px">
        <div style="font-size:12px;font-weight:500;color:var(--text-muted);margin-bottom:10px">Динаміка балів</div>
        ${sparkSvg}
        <div style="display:flex;justify-content:space-between;font-size:10px;color:var(--text-muted);margin-top:4px">
          <span>Розмова 1</span><span>${data.scores.length > 1 ? 'Остання' : ''}</span>
        </div>
      </div>
      <div style="background:var(--surface-1);border-radius:var(--radius);padding:14px">
        <div style="font-size:12px;font-weight:500;color:var(--text-muted);margin-bottom:8px">Що покращити</div>
        ${topFixes || '<span style="font-size:12px;color:var(--text-muted)">Поки немає даних</span>'}
      </div>
    </div>
  `;

  // Список розмов з динамікою
  const cards = data.stats.slice().reverse().map(s => `
    <div style="background:var(--surface-1);border-radius:var(--radius);padding:16px;margin-bottom:10px">
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px">
        <div style="width:44px;height:44px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:18px;font-weight:500;background:${scoreBg(s.score)};color:${scoreColor(s.score)};flex-shrink:0">${s.score}</div>
        <div style="flex:1">
          <div style="font-size:14px;font-weight:500;color:var(--text-primary)">${esc(s.customer_name)||"Без імені"} · <span style="font-family:var(--font-mono);font-size:12px;color:var(--text-muted)">${CH_LABELS[s.channel]||s.channel}</span></div>
          <div style="font-size:12px;color:var(--text-muted)">${fmtTime(s.updated_at)} · ${s.message_count} повідомл.${s.operator_name ? ` · оператор ${esc(s.operator_name)}` : ""}</div>
        </div>
        <div style="text-align:right;flex-shrink:0">
          ${s.trend !== "first" ? `
          <div style="font-size:18px;font-weight:500;color:${trendColor(s.trend)}">${trendIcon(s.trend)}</div>
          <div style="font-size:11px;color:var(--text-muted)">${s.prev_avg != null ? `попер. сер. ${s.prev_avg}` : ""}</div>` : `<div style="font-size:11px;color:var(--text-muted)">перша розмова</div>`}
        </div>
      </div>

      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:12px">
        <div><div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">Тон</div>${ratingBar(s.tone_rating)}</div>
        <div><div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">Чіткість</div>${ratingBar(s.clarity_rating)}</div>
        <div><div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">Вирішення</div>${ratingBar(s.resolution_rating)}</div>
      </div>

      <div style="font-size:13px;color:var(--text-secondary);margin-bottom:10px">${esc(s.summary)}</div>

      ${s.strengths?.length ? `
      <div style="margin-bottom:8px">
        <div style="font-size:11px;font-weight:500;color:var(--text-muted);text-transform:uppercase;letter-spacing:.06em;margin-bottom:4px">Добре</div>
        ${s.strengths.map(t=>`<div style="font-size:12px;color:var(--text-secondary);padding:2px 0">✓ ${esc(t)}</div>`).join("")}
      </div>` : ""}

      ${s.improvements?.length ? `
      <div style="margin-bottom:8px">
        <div style="font-size:11px;font-weight:500;color:var(--text-muted);text-transform:uppercase;letter-spacing:.06em;margin-bottom:4px">Покращити</div>
        ${s.improvements.map(t=>`<div style="font-size:12px;color:var(--text-secondary);padding:2px 0">→ ${esc(t)}</div>`).join("")}
      </div>` : ""}

      ${s.operator_feedback ? `
      <div style="background:var(--surface-0);border-left:2px solid var(--border-strong);padding:8px 12px;border-radius:0 4px 4px 0;font-size:12px;color:var(--text-secondary);font-style:italic">
        "${esc(s.operator_feedback)}"
      </div>` : ""}
    </div>
  `).join("");

  container.innerHTML = dashboard + cards;
}

// ===== AI STATUS CHECK (через бекенд, не напряму до Anthropic) =====
async function checkAiStatus(){
  const badge = document.getElementById("aiStatusBadge");
  if(!badge) return;
  try {
    const res = await apiFetch("/api/ai-status");
    if(res.ok){
      const d = await res.json();
      badge.textContent = d.provider === "none" ? "Потрібен API ключ" : `${d.provider_label} активний`;
      badge.className = `channel-badge ${d.provider === "none" ? "pending" : "ok"}`;
    }
  } catch {
    badge.textContent = "Недоступно";
    badge.className = "channel-badge pending";
  }
}

// ===== DASHBOARD =====
document.getElementById("refreshDashboard").addEventListener("click", loadDashboard);

async function loadDashboard(){
  const res = await apiFetch("/api/reports/dashboard");
  if(!res.ok) return;
  const d = await res.json();
  renderDashboard(d);
}

function statCard(value, label){
  return `<div style="background:var(--kraft);border-radius:var(--radius);padding:16px">
    <div style="font-size:24px;font-weight:700;font-family:var(--mono)">${value}</div>
    <div style="font-size:12px;color:rgba(34,27,20,.6);margin-top:4px">${label}</div>
  </div>`;
}

function renderDashboard(d){
  const el = document.getElementById("dashboardContent");
  const c = d.conversion;

  const maxCount = Math.max(1, ...d.peak_hours.map(h => h.count));
  const barsW = 640, barsH = 90, barW = barsW / 24 - 3;
  const bars = d.peak_hours.map((h, i) => {
    const barH = (h.count / maxCount) * (barsH - 16);
    const x = i * (barsW / 24) + 1.5;
    const y = barsH - barH;
    return `<rect x="${x}" y="${y}" width="${barW}" height="${barH || 1}" rx="2" fill="var(--rust)"/>
      ${h.count ? `<text x="${x + barW/2}" y="${y - 4}" text-anchor="middle" font-size="9" fill="var(--ink)" font-family="monospace">${h.count}</text>` : ""}`;
  }).join("");
  const hourLabels = [0,6,12,18].map(h => `<span>${String(h).padStart(2,"0")}:00</span>`).join("");

  el.innerHTML = `
    <div style="font-size:12px;font-weight:600;color:rgba(34,27,20,.5);text-transform:uppercase;letter-spacing:.05em;margin:16px 0 8px">Виручка</div>
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px">
      ${statCard(d.revenue_today + " ₴", `Сьогодні · ${d.orders_today} замовл.`)}
      ${statCard(d.revenue_week + " ₴", `Цей тиждень · ${d.orders_week} замовл.`)}
      ${statCard(d.revenue_month + " ₴", `Цей місяць · ${d.orders_month} замовл.`)}
    </div>

    <div style="font-size:12px;font-weight:600;color:rgba(34,27,20,.5);text-transform:uppercase;letter-spacing:.05em;margin:20px 0 8px">Ключові показники</div>
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px">
      ${statCard(d.avg_check_month + " ₴", "Середній чек (місяць)")}
      ${statCard(c.rate_pct + "%", `Конверсія розмов у замовлення (${c.converted}/${c.total})`)}
      ${statCard(c.total ? (c.ai_only_rate_pct + "% / " + c.escalated_rate_pct + "%") : "—", "Конверсія: AI сам / передано людині")}
    </div>

    <div style="font-size:12px;font-weight:600;color:rgba(34,27,20,.5);text-transform:uppercase;letter-spacing:.05em;margin:20px 0 8px">Пікові години (останні 30 днів)</div>
    <div style="background:var(--kraft);border-radius:var(--radius);padding:16px">
      <svg width="100%" height="${barsH}" viewBox="0 0 ${barsW} ${barsH}" preserveAspectRatio="none">${bars}</svg>
      <div style="display:flex;justify-content:space-between;font-size:11px;color:rgba(34,27,20,.5);font-family:var(--mono);margin-top:4px">${hourLabels}</div>
    </div>
  `;
}

// ===== GLOBAL SEARCH =====
let globalSearchTimer = null;
const globalSearchInput = document.getElementById("globalSearch");
const searchResultsEl = document.getElementById("searchResults");

globalSearchInput.addEventListener("input", () => {
  clearTimeout(globalSearchTimer);
  const q = globalSearchInput.value.trim();
  if(q.length < 2){ searchResultsEl.hidden = true; return; }
  globalSearchTimer = setTimeout(() => runGlobalSearch(q), 300);
});

document.addEventListener("click", e => {
  if(!e.target.closest(".topbar")) searchResultsEl.hidden = true;
});

async function runGlobalSearch(q){
  const res = await apiFetch(`/api/search?q=${encodeURIComponent(q)}`);
  if(!res.ok) return;
  const data = await res.json();
  renderSearchResults(data);
}

function renderSearchResults(data){
  const groups = [];
  if(data.customers.length){
    groups.push(`<div class="search-group-title">Клієнти</div>` + data.customers.map(c => `
      <div class="search-result-item" data-type="customer" data-id="${c.id}">
        <div class="search-result-name">${esc(c.name)}</div>
        <div class="search-result-sub">${esc(c.phone)||"—"}</div>
      </div>`).join(""));
  }
  if(data.orders.length){
    groups.push(`<div class="search-group-title">Заявки</div>` + data.orders.map(o => `
      <div class="search-result-item" data-type="order" data-id="${o.id}">
        <div class="search-result-name">№${o.id} · ${esc(o.name)||"Без імені"} · ${o.total} ₴</div>
        <div class="search-result-sub">${esc(o.phone)||"—"} · ${ORD_STATUS[o.status]||o.status}</div>
      </div>`).join(""));
  }
  if(data.conversations.length){
    groups.push(`<div class="search-group-title">Повідомлення</div>` + data.conversations.map(c => `
      <div class="search-result-item" data-type="conv" data-ch="${c.channel}" data-eid="${esc(c.external_id)}">
        <div class="search-result-name">${esc(c.customer_name)||"Без імені"} · ${CH_LABELS[c.channel]||c.channel}</div>
        <div class="search-result-sub">${esc(c.snippet)}</div>
      </div>`).join(""));
  }

  searchResultsEl.innerHTML = groups.join("") || `<div class="search-empty">Нічого не знайдено</div>`;
  searchResultsEl.hidden = false;

  searchResultsEl.querySelectorAll(".search-result-item").forEach(el => {
    el.addEventListener("click", () => {
      searchResultsEl.hidden = true;
      globalSearchInput.value = "";
      const type = el.dataset.type;
      if(type === "customer"){
        document.querySelector('[data-section="customers"]').click();
        setTimeout(() => openCustomer(parseInt(el.dataset.id)), 150);
      } else if(type === "order"){
        document.querySelector('[data-section="orders"]').click();
      } else if(type === "conv"){
        document.querySelector('[data-section="inbox"]').click();
        openConv(el.dataset.ch, el.dataset.eid);
      }
    });
  });
}

// ===== OPERATORS =====
document.getElementById("addOperatorBtn").addEventListener("click", async () => {
  const name = document.getElementById("opName").value.trim();
  const login = document.getElementById("opLogin").value.trim();
  const password = document.getElementById("opPassword").value;
  const statusEl = document.getElementById("opStatus");
  statusEl.textContent = ""; statusEl.className = "form-status";
  if(!name || !login || !password){ statusEl.textContent = "Заповніть всі поля"; statusEl.classList.add("err"); return; }
  const res = await apiFetch("/api/operators", "POST", {name, login, password});
  if(res.ok){
    document.getElementById("opName").value = "";
    document.getElementById("opLogin").value = "";
    document.getElementById("opPassword").value = "";
    statusEl.textContent = "Додано!"; statusEl.classList.add("ok");
    loadOperators();
  } else {
    const err = await res.json().catch(()=>({}));
    statusEl.textContent = err.detail || "Помилка"; statusEl.classList.add("err");
  }
});

async function loadOperators(){
  const res = await apiFetch("/api/operators");
  if(!res.ok) return;
  const ops = await res.json();
  const list = document.getElementById("operatorsList");
  list.innerHTML = ops.map(o => `
    <li class="pub-item">
      <div class="pub-item-top">
        <span>${esc(o.name)} <span style="opacity:.6;font-family:var(--mono)">@${esc(o.login)}</span></span>
        <span class="${o.active?"pub-status-ok":"pub-status-partial"}">${o.active?"Активний":"Вимкнено"}</span>
      </div>
      <button class="esc-btn ${o.active?"esc-human":"esc-sales"}" style="margin-top:6px" onclick="toggleOperator(${o.id}, ${!o.active})">
        ${o.active ? "Деактивувати" : "Активувати"}
      </button>
    </li>
  `).join("") || "<li style='font-size:13px;color:rgba(34,27,20,.5)'>Операторів ще немає</li>";
}

async function toggleOperator(id, active){
  await apiFetch(`/api/operators/${id}`, "PATCH", {active});
  loadOperators();
}

// ===== KNOWLEDGE BASE =====
document.getElementById("addKnowledgeBtn").addEventListener("click", async () => {
  const title = document.getElementById("kbTitle").value.trim();
  const content = document.getElementById("kbContent").value.trim();
  const statusEl = document.getElementById("kbStatus");
  statusEl.textContent = ""; statusEl.className = "form-status";
  if(!title || !content){ statusEl.textContent = "Заповніть заголовок і текст"; statusEl.classList.add("err"); return; }
  const res = await apiFetch("/api/knowledge", "POST", {title, content});
  if(res.ok){
    document.getElementById("kbTitle").value = "";
    document.getElementById("kbContent").value = "";
    statusEl.textContent = "Додано!"; statusEl.classList.add("ok");
    loadKnowledge();
  } else { statusEl.textContent = "Помилка"; statusEl.classList.add("err"); }
});

async function loadKnowledge(){
  const res = await apiFetch("/api/knowledge");
  if(!res.ok) return;
  const entries = await res.json();
  const list = document.getElementById("knowledgeList");
  list.innerHTML = entries.map(e => `
    <li class="pub-item">
      <div class="pub-item-top">
        <span>${esc(e.title)}</span>
        <span class="${e.active?"pub-status-ok":"pub-status-partial"}">${e.active?"Активний":"Вимкнено"}</span>
      </div>
      <div style="font-size:13px;color:rgba(34,27,20,.7);margin-bottom:6px">${esc(e.content)}</div>
      <div style="display:flex;gap:6px">
        <button class="esc-btn ${e.active?"esc-human":"esc-sales"}" onclick="toggleKnowledge(${e.id}, ${!e.active})">${e.active?"Вимкнути":"Увімкнути"}</button>
        <button class="esc-btn esc-done" onclick="deleteKnowledge(${e.id})">Видалити</button>
      </div>
    </li>
  `).join("") || "<li style='font-size:13px;color:rgba(34,27,20,.5)'>Записів ще немає</li>";
}

async function toggleKnowledge(id, active){
  await apiFetch(`/api/knowledge/${id}`, "PATCH", {active});
  loadKnowledge();
}

async function deleteKnowledge(id){
  await apiFetch(`/api/knowledge/${id}`, "DELETE");
  loadKnowledge();
}

// ===== POLLING =====
function startPolling(){
  stopPolling();
  pollTimer = setInterval(async () => {
    loadInbox();
    checkNewOrders();
    if(activeConv) loadThread();
    const sec = document.querySelector(".nav-item.active")?.dataset?.section;
    if(sec === "kanban") loadKanban();
  }, 8000);
}
function stopPolling(){ if(pollTimer) clearInterval(pollTimer); pollTimer = null; }

// ===== UTILS =====
function esc(str){ if(!str) return str; return String(str).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch])); }
function fmtTime(iso){ try { return new Date(iso).toLocaleString("uk-UA",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"}); } catch { return iso; } }

// ===== KANBAN =====
document.getElementById("refreshKanban").addEventListener("click", loadKanban);
document.getElementById("kanbanChannelFilter").addEventListener("change", loadKanban);

// Перемикання вкладок канбану
document.querySelectorAll(".kanban-tab").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".kanban-tab").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    activeKanbanTab = btn.dataset.ktab;
    const isConv = activeKanbanTab === "conversations";
    document.getElementById("kanbanConvBoard").hidden = !isConv;
    document.getElementById("kanbanOrderBoard").hidden = isConv;
    document.getElementById("kanbanChannelFilter").style.display = isConv ? "" : "none";
    loadKanban();
  });
});

async function loadKanban(){
  if(activeKanbanTab === "conversations") await loadKanbanConversations();
  else await loadKanbanOrders();
}

// --- Розмови ---
async function loadKanbanConversations(){
  const channel = document.getElementById("kanbanChannelFilter").value;
  const res = await apiFetch("/api/conversations");
  if(!res.ok) return;
  let convs = await res.json();
  if(channel) convs = convs.filter(c => c.channel === channel);

  const cols = {ai:[], human:[], sales:[], done:[]};
  for(const c of convs){
    const st = c.status || "ai";
    if(cols[st]) cols[st].push(c);
  }

  for(const [status, cards] of Object.entries(cols)){
    const col = document.getElementById("col-" + status);
    const cnt = document.getElementById("cnt-" + status);
    if(!col) continue;
    cnt.textContent = cards.length;
    col.innerHTML = cards.map(c => `
      <div class="kanban-card" draggable="true"
           data-ch="${c.channel}" data-eid="${esc(c.external_id)}"
           data-status="${status}">
        <div class="kanban-card-top">
          <span class="kanban-card-name">${esc(c.customer_name)||"Без імені"}</span>
          <div style="display:flex;gap:4px;align-items:center">
            ${c.unread ? '<span class="kanban-card-unread"></span>' : ''}
            <span class="channel-pill-small">${CH_LABELS[c.channel]||c.channel}</span>
          </div>
        </div>
        <p class="kanban-card-msg">${esc(c.last_message)}</p>
        <div class="kanban-card-footer">
          <span class="kanban-card-time">${fmtTime(c.last_at)}</span>
          <span style="display:flex;gap:4px">
            ${c.assigned_to ? `<span class="channel-pill-small">👤 ${esc(c.assigned_to)}</span>` : ""}
            ${c.quality_score ? `<span class="status-pill" style="background:#f3e5f5;color:#4a148c">★${c.quality_score}</span>` : ""}
          </span>
        </div>
      </div>
    `).join("") || '<p class="kanban-empty-col">Порожньо</p>';

    col.querySelectorAll(".kanban-card").forEach(card => {
      card.addEventListener("dragstart", e => { draggedCard = card; draggedOrderId = null; card.classList.add("dragging"); });
      card.addEventListener("dragend", e => { card.classList.remove("dragging"); draggedCard = null; });
      card.addEventListener("click", () => {
        document.querySelector('[data-section="inbox"]').click();
        openConv(card.dataset.ch, card.dataset.eid);
      });
    });
  }
}

// --- Замовлення ---
const ORDER_STATUSES = ["new","confirmed","cooking","delivering","done"];
const ORDER_STATUS_LABELS = {new:"Нова",confirmed:"Підтверджена",cooking:"Готується",delivering:"В дорозі",done:"Виконано",cancelled:"Скасовано"};

async function loadKanbanOrders(){
  const res = await apiFetch("/api/orders");
  if(!res.ok) return;
  const orders = await res.json();

  // Активні + завершені окремо (cancelled ховаємо в done)
  const cols = {new:[], confirmed:[], cooking:[], delivering:[], done:[]};
  for(const o of orders){
    const st = o.status === "cancelled" ? "done" : o.status;
    if(cols[st]) cols[st].push(o);
  }

  for(const [status, cards] of Object.entries(cols)){
    const col = document.getElementById("ocol-" + status);
    const cnt = document.getElementById("ocnt-" + status);
    if(!col) continue;
    cnt.textContent = cards.length;
    col.innerHTML = cards.map(o => `
      <div class="kanban-card ${o.status==='done'||o.status==='cancelled' ? 'kanban-card-closed' : ''}"
           draggable="${o.status!=='done'&&o.status!=='cancelled'}"
           data-order-id="${o.id}" data-order-status="${o.status}">
        <div class="kanban-card-top">
          <span class="kanban-card-name">${esc(o.name)||"Без імені"} #${o.id}</span>
          <span class="channel-pill-small">${o.total} ₴</span>
        </div>
        ${o.address ? `<p class="kanban-card-msg">📍 ${esc(o.address)}</p>` : ""}
        ${o.phone ? `<p class="kanban-card-msg" style="margin-top:2px">📞 ${esc(o.phone)}</p>` : ""}
        <div class="kanban-card-footer">
          <span class="kanban-card-time">${fmtTime(o.created_at)}</span>
          ${o.status==='cancelled' ? '<span style="font-size:10px;color:var(--rust);font-weight:700">Скасовано</span>' : ''}
        </div>
      </div>
    `).join("") || '<p class="kanban-empty-col">Порожньо</p>';

    col.querySelectorAll(".kanban-card").forEach(card => {
      const oid = card.dataset.orderId;
      const st = card.dataset.orderStatus;
      if(st === "done" || st === "cancelled") return;
      card.addEventListener("dragstart", e => { draggedOrderId = oid; draggedCard = null; card.classList.add("dragging"); });
      card.addEventListener("dragend", e => { card.classList.remove("dragging"); draggedOrderId = null; });
      card.addEventListener("click", () => {
        // Відкриваємо вкладку Заявки
        document.querySelector('[data-section="orders"]').click();
      });
    });
  }

  // Drag-leave прибираємо клас
  document.querySelectorAll("#kanbanOrderBoard .kanban-cards").forEach(col => {
    col.addEventListener("dragleave", e => { if(!col.contains(e.relatedTarget)) col.classList.remove("drag-over"); });
  });
}

function onDragOver(e){ e.preventDefault(); e.currentTarget.classList.add("drag-over"); }

async function onDrop(e, newStatus){
  e.preventDefault();
  e.currentTarget.classList.remove("drag-over");
  if(!draggedCard) return;
  const ch = draggedCard.dataset.ch;
  const eid = draggedCard.dataset.eid;
  const oldStatus = draggedCard.dataset.status;
  if(oldStatus === newStatus) return;
  await apiFetch(`/api/conversations/${ch}/${encodeURIComponent(eid)}/escalate`, "POST", {to: newStatus});
  await loadKanban();
  if(newStatus === "done") setTimeout(loadReports, 3000);
}

async function onDropOrder(e, newStatus){
  e.preventDefault();
  e.currentTarget.classList.remove("drag-over");
  if(!draggedOrderId) return;
  await apiFetch(`/api/orders/${draggedOrderId}`, "PATCH", {status: newStatus});
  // Синхронізуємо таблицю заявок
  await loadKanban();
  await loadOrders();
  draggedOrderId = null;
}

// Drag-leave для розмов
document.querySelectorAll("#kanbanConvBoard .kanban-cards").forEach(col => {
  col.addEventListener("dragleave", e => { if(!col.contains(e.relatedTarget)) col.classList.remove("drag-over"); });
});

// ===== CUSTOMERS =====
document.getElementById("refreshCustomers").addEventListener("click", () => loadCustomers());
let customerSearchTimer = null;
document.getElementById("customerSearch").addEventListener("input", e => {
  clearTimeout(customerSearchTimer);
  customerSearchTimer = setTimeout(() => loadCustomers(e.target.value.trim()), 300);
});

async function loadCustomers(q = ""){
  const url = q ? `/api/customers?q=${encodeURIComponent(q)}` : "/api/customers";
  const res = await apiFetch(url);
  if(!res.ok) return;
  const customers = await res.json();
  renderCustomerList(customers);
}

function initials(name){
  if(!name || name === "Без імені") return "?";
  return name.split(" ").map(w=>w[0]).join("").toUpperCase().slice(0,2);
}

function renderCustomerList(customers){
  const list = document.getElementById("customersList");
  const empty = document.getElementById("customersEmpty");
  if(!customers.length){ list.innerHTML=""; empty.hidden=false; return; }
  empty.hidden = true;
  list.innerHTML = customers.map(c => `
    <li class="customer-item" data-id="${c.id}">
      <div class="customer-avatar">${initials(c.name)}</div>
      <div class="customer-info">
        <div class="customer-name">${esc(c.name)}</div>
        <div class="customer-phone">${esc(c.phone)||"—"}</div>
        <div class="customer-stats-mini">
          <span class="customer-stat-mini">${c.total_orders} замовл.</span>
          <span class="customer-stat-mini">·</span>
          <span class="customer-stat-mini">${c.total_spent} ₴</span>
          ${c.channels.map(ch=>`<span class="channel-pill-small">${CH_LABELS[ch]||ch}</span>`).join("")}
        </div>
      </div>
    </li>
  `).join("");
  list.querySelectorAll(".customer-item").forEach(el => {
    el.addEventListener("click", () => {
      list.querySelectorAll(".customer-item").forEach(i=>i.classList.remove("active"));
      el.classList.add("active");
      openCustomer(parseInt(el.dataset.id));
    });
  });
}

let notesSaveTimer = null;

async function openCustomer(id){
  const res = await apiFetch(`/api/customers/${id}`);
  if(!res.ok) return;
  const c = await res.json();
  renderCustomerProfile(c);
}

function renderCustomerProfile(c){
  const panel = document.getElementById("customerProfile");
  const firstDate = c.first_order_at ? fmtTime(c.first_order_at) : "—";
  const lastDate = c.last_order_at ? fmtTime(c.last_order_at) : "—";

  panel.innerHTML = `
    <div class="profile-header">
      <div class="profile-avatar">${initials(c.name)}</div>
      <div>
        <div class="profile-name">${esc(c.name)}</div>
        <div class="profile-phone">${esc(c.phone)||"Телефон не вказано"}</div>
        <div class="profile-channels">
          ${c.channels.map(ch=>`<span class="channel-pill-small">${ch.label}</span>`).join("")}
        </div>
      </div>
    </div>

    <div class="profile-stats">
      <div class="profile-stat">
        <div class="profile-stat-n">${c.total_orders}</div>
        <div class="profile-stat-l">Замовлень</div>
      </div>
      <div class="profile-stat">
        <div class="profile-stat-n">${c.total_spent} ₴</div>
        <div class="profile-stat-l">Витрачено</div>
      </div>
      <div class="profile-stat">
        <div class="profile-stat-n">${c.avg_check} ₴</div>
        <div class="profile-stat-l">Середній чек</div>
      </div>
    </div>

    <div class="profile-notes">
      <label>Нотатки про клієнта</label>
      <textarea id="notesField" placeholder="Наприклад: любить без цибулі, алергія на горіхи...">${esc(c.notes||"")}</textarea>
      <div class="notes-saved" id="notesSaved" hidden>Збережено ✓</div>
    </div>

    <div class="profile-history">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <span style="font-size:12px;color:rgba(34,27,20,.5)">Перше: ${firstDate} · Останнє: ${lastDate}</span>
      </div>
      <div class="profile-history-tabs">
        <button class="history-tab active" data-htab="orders">Замовлення (${c.total_orders})</button>
        <button class="history-tab" data-htab="convs">Розмови (${c.conversations.length})</button>
      </div>
      <div id="historyContent">${renderOrdersHistory(c.orders)}</div>
    </div>
  `;

  // Авто-збереження нотаток
  document.getElementById("notesField").addEventListener("input", () => {
    clearTimeout(notesSaveTimer);
    notesSaveTimer = setTimeout(async () => {
      const text = document.getElementById("notesField").value;
      const r = await apiFetch(`/api/customers/${c.id}/notes`, "PATCH", {notes: text});
      if(r.ok){
        const s = document.getElementById("notesSaved");
        s.hidden = false;
        setTimeout(()=>{ if(s) s.hidden=true; }, 2000);
      }
    }, 800);
  });

  // Вкладки замовлення/розмови
  panel.querySelectorAll(".history-tab").forEach(tab => {
    tab.addEventListener("click", () => {
      panel.querySelectorAll(".history-tab").forEach(t=>t.classList.remove("active"));
      tab.classList.add("active");
      const content = document.getElementById("historyContent");
      if(tab.dataset.htab === "orders") content.innerHTML = renderOrdersHistory(c.orders);
      else content.innerHTML = renderConvsHistory(c.conversations);
    });
  });
}

function renderOrdersHistory(orders){
  if(!orders.length) return '<p style="font-size:13px;color:rgba(34,27,20,.5);padding:8px 0">Замовлень ще немає</p>';
  return `<div class="history-list">${orders.map(o => `
    <div class="history-order">
      <div class="history-order-head">
        <span class="history-order-id">#${o.id}</span>
        <span class="status-pill ${o.status==="Виконана"?"pill-done":"pill-ai"}">${esc(o.status)}</span>
        <span style="font-size:12px;font-family:var(--mono);font-weight:700">${o.total} ₴</span>
      </div>
      <div class="history-order-items">${(o.items||[]).map(i=>`${esc(i.name)} ×${i.qty}`).join(", ")||"—"}</div>
      ${o.address ? `<div style="font-size:11px;color:rgba(34,27,20,.5);margin-top:4px">📍 ${esc(o.address)}</div>` : ""}
      <div style="font-size:11px;color:rgba(34,27,20,.45);margin-top:4px">${fmtTime(o.created_at)}</div>
    </div>
  `).join("")}</div>`;
}

function renderConvsHistory(convs){
  if(!convs.length) return '<p style="font-size:13px;color:rgba(34,27,20,.5);padding:8px 0">Розмов ще немає</p>';
  return `<div class="history-list">${convs.map(cv => `
    <div class="history-conv" onclick="document.querySelector('[data-section=inbox]').click();openConv('${cv.channel}','${cv.external_id}')">
      <div>
        <div style="font-size:13px;font-weight:600">${esc(cv.channel_label)}</div>
        <div style="font-size:12px;color:rgba(34,27,20,.55)">${fmtTime(cv.updated_at)}</div>
      </div>
      <div style="display:flex;gap:6px;align-items:center">
        ${STATUS_PILLS[cv.status]||""}
        ${cv.quality_score ? `<span class="status-pill" style="background:#f3e5f5;color:#4a148c">★${cv.quality_score}</span>` : ""}
      </div>
    </div>
  `).join("")}</div>`;
}
