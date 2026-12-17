import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// ====================================================
// ВСТАВЬ СВОИ ЗНАЧЕНИЯ ИЗ SUPABASE → SETTINGS → API
const SUPABASE_URL = 'https://zrlqckuowoomkhcugyjp.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_9WXGoVyStTGX1VZkkEPR1w_kh3W2AIP';
// ====================================================

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
});

const state = {
  user: null,
  lists: [],
  items: {},
  profiles: {},
  channels: new Map(),
  loading: true,
  screen: 'loading'
};

const appEl = document.getElementById('app');

const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

const firstLetter = s => (s || '?').trim()[0]?.toUpperCase() || '?';

function displayName(userId) {
  if (userId === state.user?.id) return 'Вы';
  return state.profiles[userId] || 'Пользователь';
}

// ==================== AUTH ====================
async function initAuth() {
  const { data: { session } } = await supabase.auth.getSession();
  await handleSession(session);

  supabase.auth.onAuthStateChange(async (event, session) => {
    if (event === 'TOKEN_REFRESHED') return;
    await handleSession(session);
  });
}

async function handleSession(session) {
  if (session?.user) {
    state.user = session.user;
    await loadAllData();
    state.screen = state.lists.length ? 'main' : 'no-lists';
  } else {
    state.user = null;
    state.lists = [];
    state.items = {};
    state.profiles = {};
    state.screen = 'auth';
    unsubscribeAll();
  }
  state.loading = false;
  render();
}

async function signInWithEmail(email) {
  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: { emailRedirectTo: window.location.origin }
  });
  if (error) throw error;
}

async function signOut() {
  unsubscribeAll();
  await supabase.auth.signOut();
}

// ==================== DATA ====================
async function loadAllData() {
  const { data: rows, error } = await supabase
    .from('list_members')
    .select('list_id, lists(id, name, is_main, owner_id, created_at)')
    .eq('user_id', state.user.id);
  if (error) { console.error(error); return; }

  state.lists = (rows || [])
    .map(r => r.lists)
    .filter(Boolean)
    .sort((a, b) => {
      if (a.is_main !== b.is_main) return a.is_main ? -1 : 1;
      return new Date(a.created_at) - new Date(b.created_at);
    });

  if (!state.lists.length) { state.items = {}; return; }

  const { data: itemRows } = await supabase
    .from('items')
    .select('*')
    .in('list_id', state.lists.map(l => l.id));

  state.items = {};
  state.lists.forEach(l => { state.items[l.id] = []; });
  (itemRows || []).forEach(i => state.items[i.list_id]?.push(i));

  await loadProfiles();
  subscribeToLists();
}

async function loadProfiles() {
  const ids = new Set([state.user.id]);
  state.lists.forEach(l => l.owner_id && ids.add(l.owner_id));
  Object.values(state.items).flat().forEach(i => {
    if (i.added_by) ids.add(i.added_by);
    if (i.checked_by) ids.add(i.checked_by);
  });

  const { data } = await supabase
    .from('profiles')
    .select('id, display_name')
    .in('id', Array.from(ids));

  state.profiles = {};
  (data || []).forEach(p => { state.profiles[p.id] = p.display_name; });
}

// ==================== REALTIME ====================
function subscribeToLists() {
  unsubscribeAll();
  state.lists.forEach(list => {
    const ch = supabase
      .channel(`items-${list.id}`)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'items',
        filter: `list_id=eq.${list.id}`
      }, payload => handleItemEvent(list.id, payload))
      .subscribe();
    state.channels.set(list.id, ch);
  });
}

function unsubscribeAll() {
  state.channels.forEach(ch => { try { ch.unsubscribe(); } catch {} });
  state.channels.clear();
}

function handleItemEvent(listId, payload) {
  const items = state.items[listId] || (state.items[listId] = []);
  if (payload.eventType === 'INSERT') {
    if (!items.some(i => i.id === payload.new.id)) items.push(payload.new);
  } else if (payload.eventType === 'UPDATE') {
    const idx = items.findIndex(i => i.id === payload.new.id);
    if (idx >= 0) items[idx] = payload.new;
  } else if (payload.eventType === 'DELETE') {
    state.items[listId] = items.filter(i => i.id !== payload.old.id);
  }
  refreshListSection(listId);
}

// ВРЕМЕННО, перед createList(...)
const { data: { session } } = await supabase.auth.getSession();
console.log('SESSION:', session?.user?.id, '| access_token length:', session?.access_token?.length);

// ==================== ACTIONS ====================
async function createList(name, isMain = false) {
  const { data, error } = await supabase.rpc('create_list', {
    p_name: name,
    p_is_main: isMain
  });
  if (error) throw error;

  state.lists.push(data);
  state.items[data.id] = [];
  state.lists.sort((a, b) => {
    if (a.is_main !== b.is_main) return a.is_main ? -1 : 1;
    return new Date(a.created_at) - new Date(b.created_at);
  });
  subscribeToLists();
  if (state.screen === 'main') renderListsIntoDOM();
  return data;
}

async function deleteList(listId) {
  const { error } = await supabase.from('lists').delete().eq('id', listId);
  if (error) throw error;
  state.lists = state.lists.filter(l => l.id !== listId);
  delete state.items[listId];
  state.channels.get(listId)?.unsubscribe();
  state.channels.delete(listId);
  if (!state.lists.length) { state.screen = 'no-lists'; render(); return; }
  renderListsIntoDOM();
}

async function addItem(listId, name) {
  const { data, error } = await supabase
    .from('items')
    .insert({ list_id: listId, name, added_by: state.user.id })
    .select().single();
  if (error) throw error;
  if (!state.items[listId].some(i => i.id === data.id)) {
    state.items[listId].push(data);
    refreshListSection(listId);
  }
}

async function toggleItem(listId, itemId, checked) {
  const item = state.items[listId]?.find(i => i.id === itemId);
  if (!item) return;
  item.checked = checked;
  item.checked_by = checked ? state.user.id : null;
  refreshListSection(listId);
  const { error } = await supabase
    .from('items')
    .update({ checked, checked_by: checked ? state.user.id : null })
    .eq('id', itemId);
  if (error) console.error(error);
}

async function deleteItem(listId, itemId) {
  state.items[listId] = state.items[listId].filter(i => i.id !== itemId);
  refreshListSection(listId);
  const { error } = await supabase.from('items').delete().eq('id', itemId);
  if (error) console.error(error);
}

async function createInvite(listId) {
  const code = Math.random().toString(36).substring(2, 10).toUpperCase();
  const { error } = await supabase
    .from('invites')
    .insert({
      list_id: listId,
      code: code,
      created_by: state.user.id,
      expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
    });
  if (error) throw error;
  return code;
}

async function joinByCode(code) {
  const { error } = await supabase.rpc('join_list_by_invite', { p_code: code.toUpperCase() });
  if (error) throw error;
  await loadAllData();
  state.screen = state.lists.length ? 'main' : 'no-lists';
  render();
}

// ==================== RENDER ====================
function render() {
  if (state.loading) return renderLoading();
  if (state.screen === 'auth') return renderAuth();
  if (state.screen === 'no-lists') return renderNoLists();
  if (state.screen === 'main') return renderMain();
}

function renderLoading() {
  appEl.innerHTML = `<div class="screen center"><div><div class="spinner"></div><p class="muted">Загрузка…</p></div></div>`;
}

function renderAuth() {
  appEl.innerHTML = `
    <div class="screen center">
      <div class="card">
        <h1>🛒 Список покупок</h1>
        <p class="muted">Введите email — пришлём 8-значный код для входа. Без пароля.</p>
        <input id="emailInput" type="email" placeholder="you@example.com" autocomplete="email"
               style="width:100%;padding:11px 12px;border:1px solid #ccc;border-radius:8px;font-size:15px;margin:12px 0">
        <button id="loginBtn" class="primary">Получить код</button>
        <div id="authMsg" class="msg"></div>

        <div id="otpBlock" hidden style="margin-top:16px">
          <hr>
          <p class="muted">Проверьте почту — там 8-значный код:</p>
          <input id="otpInput" type="text" inputmode="numeric" maxlength="8"
                 placeholder="00000000" autocomplete="one-time-code"
                 style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;
                        font-size:22px;text-align:center;letter-spacing:6px;
                        font-family:ui-monospace,monospace;margin:8px 0">
          <button id="verifyBtn" class="primary">Войти</button>
          <button id="changeEmailBtn" class="link" style="margin-top:8px">← Изменить email</button>
        </div>
      </div>
    </div>`;

  const input = document.getElementById('emailInput');
  const loginBtn = document.getElementById('loginBtn');
  const msg = document.getElementById('authMsg');
  const otpBlock = document.getElementById('otpBlock');
  const otpInput = document.getElementById('otpInput');
  const verifyBtn = document.getElementById('verifyBtn');
  const changeBtn = document.getElementById('changeEmailBtn');

  let sentToEmail = null;

  const sendCode = async () => {
    const email = input.value.trim();
    if (!email) return;
    loginBtn.disabled = true;
    msg.textContent = 'Отправляем…';
    msg.className = 'msg';
    try {
      await signInWithEmail(email);
      sentToEmail = email;
      msg.textContent = '✅ Код отправлен на ' + email;
      msg.className = 'msg ok';
      otpBlock.hidden = false;
      input.disabled = true;
      loginBtn.disabled = true;
      setTimeout(() => otpInput.focus(), 100);
    } catch (e) {
      msg.textContent = '❌ ' + (e.message || 'Ошибка');
      msg.className = 'msg err';
      loginBtn.disabled = false;
    }
  };

  const verify = async () => {
    const token = otpInput.value.replace(/\D/g, '').slice(0, 8);
    if (token.length !== 8) {
      msg.textContent = 'Введите 8 цифр';
      msg.className = 'msg err';
      return;
    }
    if (!sentToEmail) return;
    verifyBtn.disabled = true;
    msg.textContent = 'Проверяем код…';
    msg.className = 'msg';
    try {
      const { error } = await supabase.auth.verifyOtp({
        email: sentToEmail,
        token,
        type: 'email'
      });
      if (error) throw error;
      // onAuthStateChange сам подхватит сессию — экран перерисуется автоматически
    } catch (e) {
      msg.textContent = '❌ ' + (e.message || 'Неверный код');
      msg.className = 'msg err';
      verifyBtn.disabled = false;
    }
  };

  loginBtn.addEventListener('click', sendCode);
  input.addEventListener('keydown', e => e.key === 'Enter' && sendCode());

  verifyBtn.addEventListener('click', verify);
  otpInput.addEventListener('input', e => {
    e.target.value = e.target.value.replace(/\D/g, '').slice(0, 8);
  });
  otpInput.addEventListener('keydown', e => e.key === 'Enter' && verify());

  changeBtn.addEventListener('click', () => {
    sentToEmail = null;
    input.disabled = false;
    loginBtn.disabled = false;
    otpBlock.hidden = true;
    otpInput.value = '';
    msg.textContent = '';
    msg.className = 'msg';
    input.focus();
  });

  if (!sentToEmail) input.focus();
}

function renderNoLists() {
  appEl.innerHTML = `
    <div class="screen center">
      <div class="card">
        <h1>Привет!</h1>
        <p class="muted">У вас пока нет списков. Создайте основной — он всегда будет на виду. Или присоединитесь по коду.</p>
        <button id="createMainBtn" class="primary">Создать основной список</button>
        <hr>
        <p class="muted">Вас пригласили? Введите код:</p>
        <div class="row">
          <input id="joinCode" placeholder="XXXXXXXX" autocomplete="off" style="text-transform:uppercase;text-align:center;letter-spacing:2px;font-family:ui-monospace,monospace">
          <button id="joinBtn">Войти</button>
        </div>
        <div id="noListsMsg" class="msg"></div>
        <hr>
        <button id="signOutBtn" class="link">Выйти (${escapeHtml(state.user.email)})</button>
      </div>
    </div>`;

  document.getElementById('createMainBtn').addEventListener('click', async () => {
    try {
      await createList('Основной', true);
      state.screen = 'main';
      render();
    } catch (e) { alert('Ошибка: ' + e.message); }
  });

  const joinBtn = document.getElementById('joinBtn');
  const joinInput = document.getElementById('joinCode');
  const msg = document.getElementById('noListsMsg');

  joinBtn.addEventListener('click', async () => {
    const code = joinInput.value.trim();
    if (!code) return;
    joinBtn.disabled = true;
    msg.textContent = '';
    try {
      await joinByCode(code);
    } catch (e) {
      msg.textContent = '❌ ' + (e.message || 'Неверный код');
      msg.className = 'msg err';
      joinBtn.disabled = false;
    }
  });
  joinInput.addEventListener('keydown', e => e.key === 'Enter' && joinBtn.click());
  document.getElementById('signOutBtn').addEventListener('click', signOut);
}

function renderMain() {
  appEl.innerHTML = `
    <header class="top">
      <h1>🛒 Покупки</h1>
      <div class="header-actions">
        <span class="email-badge" title="${escapeHtml(state.user.email)}">${firstLetter(state.profiles[state.user.id] || state.user.email)}</span>
        <button id="signOutIcon" class="icon-btn" title="Выйти">↪</button>
      </div>
    </header>
    <div id="listsContainer"></div>
    <div class="lists-header">
      <span>Другие списки</span>
      <div class="lists-header-actions">
        <button id="showJoinList">Присоединиться</button>
        <button id="showAddList">+ Добавить</button>
      </div>
    </div>
    <div id="addListForm" class="add-list-form" hidden>
      <input id="newListName" placeholder="Название (напр. Новый год)" autocomplete="off">
      <button id="confirmNewList" class="primary">Создать</button>
      <button id="cancelNewList" class="cancel">Отмена</button>
    </div>
    <div id="otherLists"></div>

    <div id="inviteDialog" class="modal" hidden>
      <div class="modal-content">
        <h3 id="inviteTitle">Пригласить</h3>
        <p class="muted">Отправьте этот код партнёру — он введёт его при первом входе.</p>
        <div id="inviteCode" class="code-display"></div>
        <button id="copyCode" class="primary">Скопировать</button>
        <button id="closeInvite" class="cancel">Закрыть</button>
      </div>
    </div>

    <div id="joinDialog" class="modal" hidden>
      <div class="modal-content">
        <h3>Присоединиться к списку</h3>
        <p class="muted">Введите 8-символьный код приглашения</p>
        <input id="joinCodeInput" type="text" maxlength="8"
               placeholder="XXXXXXXX" autocomplete="off" class="code-input">
        <div id="joinMsg" class="msg"></div>
        <button id="joinConfirmBtn" class="primary">Войти</button>
        <button id="joinCancelBtn" class="cancel">Закрыть</button>
      </div>
    </div>`;

  document.getElementById('signOutIcon').addEventListener('click', () => {
    if (confirm('Выйти из аккаунта?')) signOut();
  });

  renderListsIntoDOM();

  // --- создание списка ---
  const addForm = document.getElementById('addListForm');
  const newInput = document.getElementById('newListName');
  document.getElementById('showAddList').addEventListener('click', () => {
    addForm.hidden = false; newInput.focus();
  });
  document.getElementById('cancelNewList').addEventListener('click', () => {
    addForm.hidden = true; newInput.value = '';
  });
  const doCreate = async () => {
    const name = newInput.value.trim();
    if (!name) return;
    newInput.value = '';
    addForm.hidden = true;
    try { await createList(name, false); } catch (e) { alert(e.message); }
  };
  document.getElementById('confirmNewList').addEventListener('click', doCreate);
  newInput.addEventListener('keydown', e => e.key === 'Enter' && doCreate());

  // --- приглашение ---
  document.getElementById('closeInvite').addEventListener('click', () => {
    document.getElementById('inviteDialog').hidden = true;
  });
  document.getElementById('copyCode').addEventListener('click', () => {
    const code = document.getElementById('inviteCode').textContent;
    navigator.clipboard.writeText(code).then(() => {
      const btn = document.getElementById('copyCode');
      btn.textContent = '✓ Скопировано';
      setTimeout(() => { btn.textContent = 'Скопировать'; }, 1500);
    });
  });

  // --- присоединение по коду ---
  const joinDialog = document.getElementById('joinDialog');
  const joinInput = document.getElementById('joinCodeInput');
  const joinMsg = document.getElementById('joinMsg');
  const joinBtn = document.getElementById('joinConfirmBtn');

  document.getElementById('showJoinList').addEventListener('click', () => {
    joinDialog.hidden = false;
    joinInput.value = '';
    joinMsg.textContent = '';
    joinMsg.className = 'msg';
    joinBtn.disabled = false;
    setTimeout(() => joinInput.focus(), 50);
  });

  document.getElementById('joinCancelBtn').addEventListener('click', () => {
    joinDialog.hidden = true;
    joinInput.value = '';
  });

  const doJoin = async () => {
    const code = joinInput.value.trim();
    if (!code) return;
    joinBtn.disabled = true;
    joinMsg.textContent = 'Проверяем код…';
    joinMsg.className = 'msg';
    try {
      await joinByCode(code);
      // joinByCode сам вызывает render() — диалог исчезнет вместе со старым DOM
    } catch (e) {
      joinMsg.textContent = '❌ ' + (e.message || 'Неверный или истёкший код');
      joinMsg.className = 'msg err';
      joinBtn.disabled = false;
    }
  };
  joinBtn.addEventListener('click', doJoin);
  joinInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); doJoin(); }
    if (e.key === 'Escape') document.getElementById('joinCancelBtn').click();
  });
}

function renderListsIntoDOM() {
  const mainC = document.getElementById('listsContainer');
  const otherC = document.getElementById('otherLists');
  if (!mainC || !otherC) return;
  mainC.innerHTML = ''; otherC.innerHTML = '';

  const main = state.lists.find(l => l.is_main);
  if (main) mainC.appendChild(createListSection(main, true));

  state.lists.filter(l => !l.is_main).forEach(l => {
    otherC.appendChild(createListSection(l, false));
  });
}

function createListSection(list, isMain) {
  const section = document.createElement('section');
  section.className = 'list-card' + (isMain ? ' main' : '');
  section.dataset.listId = list.id;

  if (isMain) {
    section.innerHTML = `
      <div class="list-header-main">
        <h2>🛒 ${escapeHtml(list.name)}</h2>
        <button class="share-btn" title="Поделиться">🔗</button>
      </div>
      <div class="add-row">
        <input type="text" class="add-input" placeholder="Что купить?" autocomplete="off">
        <button class="add-btn">+</button>
      </div>
      <ul class="items"></ul>`;
    section.querySelector('.share-btn').addEventListener('click', () => openInvite(list));
  } else {
    section.innerHTML = `
      <div class="list-header">
        <span class="chevron">▶</span>
        <h3>${escapeHtml(list.name)}</h3>
        <span class="count"></span>
        <button class="share-btn" title="Поделиться">🔗</button>
        <button class="del-list" title="Удалить">🗑</button>
      </div>
      <div class="list-body" hidden>
        <div class="add-row">
          <input type="text" class="add-input" placeholder="Что купить?" autocomplete="off">
          <button class="add-btn">+</button>
        </div>
        <ul class="items"></ul>
      </div>`;

    section.querySelector('.list-header').addEventListener('click', e => {
      if (e.target.closest('button')) return;
      const body = section.querySelector('.list-body');
      const chev = section.querySelector('.chevron');
      body.hidden = !body.hidden;
      chev.textContent = body.hidden ? '▶' : '▼';
    });
    section.querySelector('.share-btn').addEventListener('click', () => openInvite(list));
    section.querySelector('.del-list').addEventListener('click', async () => {
      const items = state.items[list.id] || [];
      const unchecked = items.filter(i => !i.checked).length;
      let msg = `Удалить список «${list.name}»?`;
      if (!items.length) msg += '\n\nСписок пуст.';
      else if (unchecked > 0) msg += `\n\n⚠️ Не куплено: ${unchecked} из ${items.length}.`;
      else msg += `\n\n🎉 Все товары куплены (${items.length}).`;
      if (!confirm(msg)) return;
      try { await deleteList(list.id); } catch (e) { alert(e.message); }
    });
  }

  const addInput = section.querySelector('.add-input');
  const addBtn = section.querySelector('.add-btn');
  const doAdd = async () => {
    const name = addInput.value.trim();
    if (!name) return;
    addInput.value = '';
    try { await addItem(list.id, name); }
    catch (e) { alert(e.message); addInput.value = name; }
  };
  addBtn.addEventListener('click', doAdd);
  addInput.addEventListener('keydown', e => e.key === 'Enter' && doAdd());

  const ul = section.querySelector('.items');
  ul.addEventListener('change', e => {
    if (!e.target.matches('input[type=checkbox]')) return;
    const li = e.target.closest('li[data-item-id]');
    if (li) toggleItem(list.id, li.dataset.itemId, e.target.checked);
  });
  ul.addEventListener('click', e => {
    if (!e.target.matches('.del')) return;
    const li = e.target.closest('li[data-item-id]');
    if (li) deleteItem(list.id, li.dataset.itemId);
  });

  renderItemsInto(section, list.id);
  updateListBadge(section, list);
  return section;
}

function renderItemsInto(section, listId) {
  const ul = section.querySelector('.items');
  if (!ul) return;
  ul.innerHTML = '';
  const items = state.items[listId] || [];
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Пока пусто';
    ul.appendChild(li);
    return;
  }
  const sorted = [...items].sort((a, b) => {
    if (a.checked !== b.checked) return a.checked ? 1 : -1;
    return new Date(b.created_at) - new Date(a.created_at);
  });
  for (const it of sorted) {
    const li = document.createElement('li');
    li.dataset.itemId = it.id;
    if (it.checked) li.classList.add('checked');
    let meta = `добавил: ${displayName(it.added_by)}`;
    if (it.checked && it.checked_by) meta += ` · купил: ${displayName(it.checked_by)}`;
    li.innerHTML = `
      <input type="checkbox" ${it.checked ? 'checked' : ''}>
      <div class="name">${escapeHtml(it.name)}
        <div class="meta">${escapeHtml(meta)}</div>
      </div>
      <button class="del" title="Удалить">✕</button>`;
    ul.appendChild(li);
  }
}

function updateListBadge(section, list) {
  if (list.is_main) return;
  const badge = section.querySelector('.count');
  if (!badge) return;
  const items = state.items[list.id] || [];
  const checked = items.filter(i => i.checked).length;
  if (!items.length) { badge.textContent = ''; badge.className = 'count'; }
  else if (checked === items.length) { badge.textContent = `✓ ${checked}/${items.length}`; badge.className = 'count done'; }
  else { badge.textContent = `${checked}/${items.length}`; badge.className = 'count'; }
}

function refreshListSection(listId) {
  const section = document.querySelector(`section[data-list-id="${listId}"]`);
  if (!section) return;
  renderItemsInto(section, listId);
  const list = state.lists.find(l => l.id === listId);
  if (list) updateListBadge(section, list);
}

async function openInvite(list) {
  try {
    const code = await createInvite(list.id);
    document.getElementById('inviteTitle').textContent = `Пригласить в «${list.name}»`;
    document.getElementById('inviteCode').textContent = code;
    document.getElementById('copyCode').textContent = 'Скопировать';
    document.getElementById('inviteDialog').hidden = false;
  } catch (e) { alert('Ошибка: ' + e.message); }
}

// ==================== BOOT ====================
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' })
    .then(reg => console.log('SW registered:', reg.scope))
    .catch(err => console.error('SW registration failed:', err));
}

(async () => {
  render();
  await initAuth();
})();
