import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL = 'https://zrlqckuowoomkhcugyjp.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_9WXGoVyStTGX1VZkkEPR1w_kh3W2AIP';

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
});

const state = {
  user: null,
  myProfile: null,   // { display_name }
  myRoles: {},
  lists: [],
  items: {},
  profiles: {},
  listMembers: {},   // listId -> [{user_id, role, display_name}]
  channels: new Map(),
  loading: true,
  screen: 'loading'
};

const appEl = document.getElementById('app');

const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

const firstLetter = s => (s || '?').trim()[0]?.toUpperCase() || '?';

function displayName(userId) {
  if (userId === state.user?.id) return state.myProfile?.display_name || 'Вы';
  return state.profiles[userId] || 'Пользователь';
}

function roleIcon(role) {
  if (role === 'owner') return '👑';
  if (role === 'admin') return '🛡️';
  return '';
}

function getCollapsedMap() {
  try { return JSON.parse(localStorage.getItem('list-collapsed') || '{}'); }
  catch { return {}; }
}
function setCollapsedMap(map) {
  localStorage.setItem('list-collapsed', JSON.stringify(map));
}
function saveCollapsed() {
  const map = {};
  state.lists.forEach(l => { if (!l.is_main) map[l.id] = !!l.collapsed; });
  setCollapsedMap(map);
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

    // Загружаем свой профиль отдельно (нужно до любых списков)
    const { data: prof } = await supabase
      .from('profiles')
      .select('display_name')
      .eq('id', state.user.id)
      .maybeSingle();
    state.myProfile = prof || { display_name: null };

    // Если ник не установлен — на экран настройки ника
    if (!state.myProfile.display_name) {
      state.screen = 'nick-setup';
      state.loading = false;
      render();
      return;
    }

    await loadAllData();
    state.screen = state.lists.length ? 'main' : 'no-lists';
  } else {
    state.user = null;
    state.myProfile = null;
    state.lists = [];
    state.items = {};
    state.profiles = {};
    state.listMembers = {};
    state.screen = 'auth';
    unsubscribeAll();
  }
  state.loading = false;
  render();
}

async function signInWithEmail(email) {
  const { error } = await supabase.auth.signInWithOtp({ email });
  if (error) throw error;
}

async function verifyOtp(email, token) {
  const { error } = await supabase.auth.verifyOtp({ email, token, type: 'email' });
  if (error) throw error;
}

async function signOut() {
  unsubscribeAll();
  await supabase.auth.signOut();
}

// ==================== DATA ====================
async function loadAllData() {
  // сохранить collapsed
  const savedCollapsed = getCollapsedMap();

  const { data: rows, error } = await supabase
    .from('list_members')
    .select('list_id, role, lists(id, name, is_main, owner_id, created_at)')
    .eq('user_id', state.user.id);
  if (error) { console.error(error); return; }
  
  state.myRoles = {};
  state.lists = (rows || []).map(r => {
    state.myRoles[r.list_id] = r.role;
    return r.lists;
  }).filter(Boolean);

  // восстановить collapsed: main всегда развёрнут, остальные — из localStorage, новые — свёрнуты
  state.lists.forEach(l => {
    if (l.is_main) l.collapsed = false;
    else if (l.id in savedCollapsed) l.collapsed = savedCollapsed[l.id];
    else l.collapsed = true;
  });

  state.lists.sort((a, b) => {
    if (a.is_main !== b.is_main) return a.is_main ? -1 : 1;
    return new Date(a.created_at) - new Date(b.created_at);
  });

  if (!state.lists.length) {
    state.items = {};
    await loadProfiles();
    return;
  }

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
  (data || []).forEach(p => { state.profiles[p.id] = p.display_name || 'Пользователь'; });
}

// ==================== REALTIME ====================
function subscribeToLists() {
  unsubscribeAll();
  state.lists.forEach(list => {
    const ch = supabase
      .channel(`list-${list.id}`)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'items',
        filter: `list_id=eq.${list.id}`
      }, payload => handleItemEvent(list.id, payload))
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'list_members',
        filter: `list_id=eq.${list.id}`
      }, () => reloadEverything())
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'lists',
        filter: `id=eq.${list.id}`
      }, payload => handleListEvent(list.id, payload))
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

function handleListEvent(listId, payload) {
  if (payload.eventType === 'DELETE') {
    state.lists = state.lists.filter(l => l.id !== listId);
    delete state.items[listId];
    const ch = state.channels.get(listId);
    if (ch) { try { ch.unsubscribe(); } catch {} state.channels.delete(listId); }
    if (!state.lists.length) { state.screen = 'no-lists'; render(); return; }
    renderListsIntoDOM();
  } else if (payload.eventType === 'UPDATE') {
    const idx = state.lists.findIndex(l => l.id === listId);
    if (idx >= 0) state.lists[idx] = { ...state.lists[idx], ...payload.new };
    renderListsIntoDOM();
  }
}

let reloadTimer = null;
function reloadEverything() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(async () => {
    await loadAllData();
    if (state.screen === 'main') renderListsIntoDOM();
  }, 300);
}

// ==================== ACTIONS ====================
async function saveNick(name) {
  const { error } = await supabase
    .from('profiles')
    .update({ display_name: name })
    .eq('id', state.user.id);
  if (error) throw error;
  state.myProfile = { display_name: name };
}

async function createList(name, isMain = false) {
  const { data, error } = await supabase.rpc('create_list', {
    p_name: name, p_is_main: isMain
  });
  if (error) throw error;

  data.collapsed = isMain ? false : true;
  state.lists.push(data);
  state.items[data.id] = [];
  state.lists.sort((a, b) => {
    if (a.is_main !== b.is_main) return a.is_main ? -1 : 1;
    return new Date(a.created_at) - new Date(b.created_at);
  });
  saveCollapsed();
  subscribeToLists();
  if (state.screen === 'main') renderListsIntoDOM();
  return data;
}

async function deleteList(listId) {
  const { error } = await supabase.from('lists').delete().eq('id', listId);
  if (error) throw error;
  state.lists = state.lists.filter(l => l.id !== listId);
  delete state.items[listId];
  const ch = state.channels.get(listId);
  if (ch) { try { ch.unsubscribe(); } catch {} state.channels.delete(listId); }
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

async function updateItemName(listId, itemId, newName) {
  const item = state.items[listId]?.find(i => i.id === itemId);
  if (!item) return;
  item.name = newName;
  refreshListSection(listId);
  const { error } = await supabase
    .from('items').update({ name: newName }).eq('id', itemId);
  if (error) { console.error(error); alert('Не удалось сохранить'); }
}

async function deleteItem(listId, itemId) {
  state.items[listId] = state.items[listId].filter(i => i.id !== itemId);
  refreshListSection(listId);
  const { error } = await supabase.from('items').delete().eq('id', itemId);
  if (error) console.error(error);
}

async function createInvite(listId) {
  const code = Math.random().toString(36).substring(2, 10).toUpperCase();
  const { error } = await supabase.from('invites').insert({
    list_id: listId, code,
    created_by: state.user.id,
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
  });
  if (error) throw error;
  return code;
}

async function joinByCode(code) {
  const codeUpper = code.trim().toUpperCase();

  const { data: invite, error: invErr } = await supabase
    .from('invites')
    .select('id, list_id, expires_at, used_by')
    .eq('code', codeUpper)
    .maybeSingle();

  if (invErr) throw invErr;
  if (!invite) throw new Error('Неверный или истёкший код');
  if (invite.used_by) throw new Error('Код уже использован');
  if (new Date(invite.expires_at) < new Date()) throw new Error('Срок действия кода истёк');

  const { error: memErr } = await supabase.from('list_members').insert({
    list_id: invite.list_id, user_id: state.user.id, role: 'member'
  });
  if (memErr) throw memErr;

  await supabase.from('invites').update({
    used_by: state.user.id, used_at: new Date().toISOString()
  }).eq('id', invite.id);

  await loadAllData();
  state.screen = state.lists.length ? 'main' : 'no-lists';
  render();
}

async function loadListMembers(listId) {
  const { data, error } = await supabase
    .from('list_members')
    .select('user_id, role, created_at')
    .eq('list_id', listId)
    .order('created_at', { ascending: true });
  if (error) { console.error(error); return []; }

  const userIds = (data || []).map(m => m.user_id);
  const { data: profs } = await supabase
    .from('profiles').select('id, display_name').in('id', userIds);
  const profMap = {};
  (profs || []).forEach(p => { profMap[p.id] = p.display_name || 'Пользователь'; });

  const members = (data || []).map(m => ({
    user_id: m.user_id,
    role: m.role,
    display_name: profMap[m.user_id] || 'Пользователь'
  }));
  state.listMembers[listId] = members;
  return members;
}

async function removeMember(listId, userId) {
  const { error } = await supabase.from('list_members').delete()
    .eq('list_id', listId).eq('user_id', userId);
  if (error) throw error;
}

async function setMemberRole(listId, userId, role) {
  const { error } = await supabase.from('list_members').update({ role })
    .eq('list_id', listId).eq('user_id', userId);
  if (error) throw error;
}

// ==================== RENDER ====================
function render() {
  if (state.loading) return renderLoading();
  if (state.screen === 'auth') return renderAuth();
  if (state.screen === 'nick-setup') return renderNickSetup();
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
        <button id="haveCodeLink" class="link" style="margin-top:8px">У меня уже есть код</button>

        <div id="otpBlock" hidden style="margin-top:16px">
          <hr>
          <p class="muted">Введите 8-значный код из письма (действителен 1 час):</p>
          <input id="otpInput" type="text" inputmode="numeric" maxlength="8"
                 placeholder="00000000" autocomplete="one-time-code"
                 style="width:100%;padding:12px;border:1px solid #ccc;border-radius:8px;
                        font-size:22px;text-align:center;letter-spacing:6px;
                        font-family:ui-monospace,monospace;margin:8px 0">
          <button id="verifyBtn" class="primary">Войти</button>
        </div>
      </div>
    </div>`;

  const input = document.getElementById('emailInput');
  const loginBtn = document.getElementById('loginBtn');
  const msg = document.getElementById('authMsg');
  const otpBlock = document.getElementById('otpBlock');
  const otpInput = document.getElementById('otpInput');
  const verifyBtn = document.getElementById('verifyBtn');
  const haveCodeLink = document.getElementById('haveCodeLink');

  let sentToEmail = null;

  const sendCode = async () => {
    const email = input.value.trim();
    if (!email) return;
    loginBtn.disabled = true;
    msg.textContent = 'Отправляем…'; msg.className = 'msg';
    try {
      await signInWithEmail(email);
      sentToEmail = email;
      msg.textContent = '✅ Код отправлен на ' + email;
      msg.className = 'msg ok';
      otpBlock.hidden = false;
      input.disabled = true; loginBtn.disabled = true;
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
      msg.textContent = 'Введите 8 цифр'; msg.className = 'msg err'; return;
    }
    const email = sentToEmail || input.value.trim();
    if (!email) { msg.textContent = 'Введите email'; msg.className = 'msg err'; return; }
    verifyBtn.disabled = true;
    msg.textContent = 'Проверяем код…'; msg.className = 'msg';
    try {
      await verifyOtp(email, token);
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

  haveCodeLink.addEventListener('click', () => {
    otpBlock.hidden = false;
    haveCodeLink.hidden = true;
    setTimeout(() => otpInput.focus(), 50);
  });

  input.focus();
}

function renderNickSetup() {
  appEl.innerHTML = `
    <div class="screen center">
      <div class="card">
        <h1>Как вас зовут?</h1>
        <p class="muted">Это имя увидят другие участники списков. Потом можно изменить.</p>
        <input id="nickInput" type="text" maxlength="30" placeholder="Например, Иван"
               autocomplete="nickname"
               style="width:100%;padding:11px 12px;border:1px solid #ccc;border-radius:8px;font-size:15px;margin:12px 0">
        <button id="saveNickBtn" class="primary">Продолжить</button>
        <div id="nickMsg" class="msg"></div>
      </div>
    </div>`;

  const input = document.getElementById('nickInput');
  const btn = document.getElementById('saveNickBtn');
  const msg = document.getElementById('nickMsg');

  const save = async () => {
    const name = input.value.trim();
    if (name.length < 2) {
      msg.textContent = 'Слишком короткое (минимум 2 символа)'; msg.className = 'msg err'; return;
    }
    if (name.length > 30) {
      msg.textContent = 'Слишком длинное (максимум 30)'; msg.className = 'msg err'; return;
    }
    if (!/^[\p{L}\p{N} _-]+$/u.test(name)) {
      msg.textContent = 'Только буквы, цифры, пробел, _ и -'; msg.className = 'msg err'; return;
    }
    btn.disabled = true;
    msg.textContent = 'Сохраняем…'; msg.className = 'msg';
    try {
      await saveNick(name);
      await loadAllData();
      state.screen = state.lists.length ? 'main' : 'no-lists';
      render();
    } catch (e) {
      msg.textContent = '❌ ' + (e.message || 'Ошибка');
      msg.className = 'msg err';
      btn.disabled = false;
    }
  };

  btn.addEventListener('click', save);
  input.addEventListener('keydown', e => e.key === 'Enter' && save());
  input.focus();
}

function renderNoLists() {
  appEl.innerHTML = `
    <div class="screen center">
      <div class="card">
        <h1>Привет, ${escapeHtml(state.myProfile?.display_name || '')}!</h1>
        <p class="muted">У вас пока нет списков. Создайте основной — он всегда будет на виду. Или присоединитесь к другому по коду приглашения.</p>
        <button id="createMainBtn" class="primary">Создать основной список</button>
        <button id="joinByCodeBtn" class="link" style="margin-top:12px">Присоединиться по коду</button>
        <hr>
        <button id="signOutBtn" class="link">Выйти</button>
      </div>
    </div>`;

  document.getElementById('createMainBtn').addEventListener('click', async () => {
    try {
      await createList('Основной', true);
      state.screen = 'main'; render();
    } catch (e) { alert('Ошибка: ' + e.message); }
  });

  document.getElementById('joinByCodeBtn').addEventListener('click', () => openJoinDialog());
  document.getElementById('signOutBtn').addEventListener('click', signOut);
}

function renderMain() {
  appEl.innerHTML = `
    <header class="top">
      <h1>🛒 Покупки</h1>
      <div class="header-actions">
        <button id="nickBtn" class="icon-btn" title="Сменить имя">${escapeHtml(state.myProfile?.display_name || 'Я')} ✏️</button>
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
        <p class="muted">Отправьте этот код партнёру — он введёт его при входе.</p>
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
    </div>

    <div id="membersDialog" class="modal" hidden>
      <div class="modal-content">
        <h3 id="membersTitle">Участники</h3>
        <div id="membersList" class="members-list"></div>
        <button id="closeMembers" class="cancel">Закрыть</button>
      </div>
    </div>

    <div id="editItemDialog" class="modal" hidden>
      <div class="modal-content">
        <h3>Редактировать позицию</h3>
        <input id="editItemInput" type="text" class="code-input" style="font-size:16px;letter-spacing:0;text-transform:none">
        <button id="editItemSave" class="primary">Сохранить</button>
        <button id="editItemCancel" class="cancel">Отмена</button>
      </div>
    </div>

    <div id="nickDialog" class="modal" hidden>
      <div class="modal-content">
        <h3>Сменить имя</h3>
        <input id="nickDialogInput" type="text" maxlength="30" class="code-input"
               style="font-size:16px;letter-spacing:0;text-transform:none">
        <div id="nickDialogMsg" class="msg"></div>
        <button id="nickDialogSave" class="primary">Сохранить</button>
        <button id="nickDialogCancel" class="cancel">Отмена</button>
      </div>
    </div>`;

  document.getElementById('signOutIcon').addEventListener('click', () => {
    if (confirm('Выйти из аккаунта?')) signOut();
  });

  // ник
  document.getElementById('nickBtn').addEventListener('click', () => {
    const inp = document.getElementById('nickDialogInput');
    const msg = document.getElementById('nickDialogMsg');
    inp.value = state.myProfile?.display_name || '';
    msg.textContent = ''; msg.className = 'msg';
    document.getElementById('nickDialog').hidden = false;
    setTimeout(() => inp.focus(), 50);
  });
  document.getElementById('nickDialogCancel').addEventListener('click', () => {
    document.getElementById('nickDialog').hidden = true;
  });
  document.getElementById('nickDialogSave').addEventListener('click', async () => {
    const inp = document.getElementById('nickDialogInput');
    const msg = document.getElementById('nickDialogMsg');
    const name = inp.value.trim();
    if (name.length < 2) { msg.textContent = 'Минимум 2 символа'; msg.className = 'msg err'; return; }
    if (!/^[\p{L}\p{N} _-]+$/u.test(name)) { msg.textContent = 'Только буквы, цифры, пробел, _ и -'; msg.className = 'msg err'; return; }
    msg.textContent = 'Сохраняем…'; msg.className = 'msg';
    try {
      await saveNick(name);
      document.getElementById('nickBtn').textContent = name + ' ✏️';
      document.getElementById('nickDialog').hidden = true;
    } catch (e) {
      msg.textContent = '❌ ' + (e.message || 'Ошибка'); msg.className = 'msg err';
    }
  });

  renderListsIntoDOM();

  // создание списка
  const addForm = document.getElementById('addListForm');
  const newInput = document.getElementById('newListName');
  document.getElementById('showAddList').addEventListener('click', () => {
    addForm.hidden = false; newInput.focus();
  });
  document.getElementById('cancelNewList').addEventListener('click', () => {
    addForm.hidden = true; newInput.value = '';
  });
  const doCreate = async () => {
    const name = newInput.value.trim(); if (!name) return;
    newInput.value = ''; addForm.hidden = true;
    try { await createList(name, false); } catch (e) { alert(e.message); }
  };
  document.getElementById('confirmNewList').addEventListener('click', doCreate);
  newInput.addEventListener('keydown', e => e.key === 'Enter' && doCreate());

  // invite dialog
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

  // join dialog
  const joinDialog = document.getElementById('joinDialog');
  const joinInput = document.getElementById('joinCodeInput');
  const joinMsg = document.getElementById('joinMsg');
  const joinBtn = document.getElementById('joinConfirmBtn');

  document.getElementById('showJoinList').addEventListener('click', () => {
    joinDialog.hidden = false; joinInput.value = ''; joinMsg.textContent = ''; joinMsg.className = 'msg'; joinBtn.disabled = false;
    setTimeout(() => joinInput.focus(), 50);
  });
  document.getElementById('joinCancelBtn').addEventListener('click', () => {
    joinDialog.hidden = true; joinInput.value = '';
  });
  const doJoin = async () => {
    const code = joinInput.value.trim(); if (!code) return;
    joinBtn.disabled = true; joinMsg.textContent = 'Проверяем код…'; joinMsg.className = 'msg';
    try {
      await joinByCode(code);
    } catch (e) {
      joinMsg.textContent = '❌ ' + (e.message || 'Неверный код'); joinMsg.className = 'msg err';
      joinBtn.disabled = false;
    }
  };
  joinBtn.addEventListener('click', doJoin);
  joinInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); doJoin(); }
    if (e.key === 'Escape') document.getElementById('joinCancelBtn').click();
  });

  // members dialog
  document.getElementById('closeMembers').addEventListener('click', () => {
    document.getElementById('membersDialog').hidden = true;
  });

  // edit item dialog
  document.getElementById('editItemCancel').addEventListener('click', () => {
    document.getElementById('editItemDialog').hidden = true;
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

  const isCollapsed = !isMain && !!list.collapsed;

  if (isMain) {
    section.innerHTML = `
      <div class="list-header-main">
        <h2>🛒 ${escapeHtml(list.name)}</h2>
        <div class="list-header-btns">
          <button class="members-btn" title="Участники">👥</button>
          <button class="share-btn" title="Поделиться">🔗</button>
        </div>
      </div>
      <div class="add-row">
        <input type="text" class="add-input" placeholder="Что купить?" autocomplete="off">
        <button class="add-btn">+</button>
      </div>
      <ul class="items"></ul>`;
  } else {
    section.innerHTML = `
      <div class="list-header">
        <span class="chevron">${isCollapsed ? '▶' : '▼'}</span>
        <h3>${escapeHtml(list.name)}</h3>
        <span class="count"></span>
        <button class="members-btn" title="Участники">👥</button>
        <button class="share-btn" title="Поделиться">🔗</button>
        <button class="del-list" title="Удалить">🗑</button>
      </div>
      <div class="list-body" ${isCollapsed ? 'hidden' : ''}>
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
      list.collapsed = !list.collapsed;
      body.hidden = list.collapsed;
      chev.textContent = list.collapsed ? '▶' : '▼';
      saveCollapsed();
    });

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

  const myRole = state.myRoles[list.id];
  const canInvite = myRole === 'owner' || myRole === 'admin';
  const shareBtn = section.querySelector('.share-btn');
  if (canInvite) {
    shareBtn.addEventListener('click', () => openInvite(list));
  } else {
    shareBtn.disabled = true;
    shareBtn.title = 'Приглашать могут только создатель и админ';
  }
  section.querySelector('.members-btn').addEventListener('click', () => openMembers(list));

  const addInput = section.querySelector('.add-input');
  const addBtn = section.querySelector('.add-btn');
  const doAdd = async () => {
    const name = addInput.value.trim(); if (!name) return;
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
    if (e.target.matches('.del')) {
      const li = e.target.closest('li[data-item-id]');
      if (li) deleteItem(list.id, li.dataset.itemId);
    } else if (e.target.matches('.edit')) {
      const li = e.target.closest('li[data-item-id]');
      if (li) openEditItem(list.id, li.dataset.itemId);
    }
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
    li.className = 'empty'; li.textContent = 'Пока пусто';
    ul.appendChild(li); return;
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
      <button class="edit" title="Редактировать">✏️</button>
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

function openEditItem(listId, itemId) {
  const item = state.items[listId]?.find(i => i.id === itemId);
  if (!item) return;
  const inp = document.getElementById('editItemInput');
  inp.value = item.name;
  document.getElementById('editItemDialog').hidden = false;
  setTimeout(() => inp.focus(), 50);

  const save = async () => {
    const newName = inp.value.trim();
    if (!newName) return;
    document.getElementById('editItemDialog').hidden = true;
    await updateItemName(listId, itemId, newName);
  };
  const saveBtn = document.getElementById('editItemSave');
  const newSaveBtn = saveBtn.cloneNode(true);
  saveBtn.parentNode.replaceChild(newSaveBtn, saveBtn);
  newSaveBtn.addEventListener('click', save);
  inp.onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); save(); }
    if (e.key === 'Escape') document.getElementById('editItemDialog').hidden = true;
  };
}

async function openMembers(list) {
  document.getElementById('membersTitle').textContent = `Участники «${list.name}»`;
  const container = document.getElementById('membersList');
  container.innerHTML = '<p class="muted">Загрузка…</p>';
  document.getElementById('membersDialog').hidden = false;

  const members = await loadListMembers(list.id);
  const myRole = members.find(m => m.user_id === state.user.id)?.role;
  const canManage = myRole === 'owner' || myRole === 'admin';
  const isOwner = myRole === 'owner';

  container.innerHTML = '';
  if (!members.length) {
    container.innerHTML = '<p class="muted">Нет участников</p>';
    return;
  }

  for (const m of members) {
    const row = document.createElement('div');
    row.className = 'member-row';
    const icon = roleIcon(m.role);
    const isMe = m.user_id === state.user.id;

    let controls = '';
    if (canManage && !isMe) {
      if (isOwner && m.role === 'member') {
        controls += `<button class="mini-btn" data-action="promote" data-uid="${m.user_id}">★</button>`;
      }
      if (isOwner && m.role === 'admin') {
        controls += `<button class="mini-btn" data-action="demote" data-uid="${m.user_id}">☆</button>`;
      }
      if (m.role === 'member' || (isOwner && m.role === 'admin')) {
        controls += `<button class="mini-btn danger" data-action="remove" data-uid="${m.user_id}">✕</button>`;
      }
    }

    row.innerHTML = `
      <div class="member-info">
        <span class="member-icon">${icon}</span>
        <span class="member-name">${escapeHtml(m.display_name)}${isMe ? ' (вы)' : ''}</span>
      </div>
      <div class="member-controls">${controls}</div>`;
    container.appendChild(row);
  }

  container.querySelectorAll('button[data-action]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const uid = btn.dataset.uid;
      const action = btn.dataset.action;
      const member = members.find(m => m.user_id === uid);
      if (!member) return;

      try {
        if (action === 'promote') {
          await setMemberRole(list.id, uid, 'admin');
        } else if (action === 'demote') {
          await setMemberRole(list.id, uid, 'member');
        } else if (action === 'remove') {
          if (!confirm(`Удалить ${member.display_name}? Все его позиции будут удалены.`)) return;
          await removeMember(list.id, uid);
        }
        await openMembers(list); // перерисовать
        await loadAllData();
        renderListsIntoDOM();
      } catch (e) { alert('Ошибка: ' + e.message); }
    });
  });
}

function openJoinDialog() {
  appEl.insertAdjacentHTML('beforeend', `
    <div id="joinDialog2" class="modal">
      <div class="modal-content">
        <h3>Присоединиться к списку</h3>
        <p class="muted">Введите 8-символьный код приглашения</p>
        <input id="joinCodeInput2" type="text" maxlength="8"
               placeholder="XXXXXXXX" autocomplete="off" class="code-input">
        <div id="joinMsg2" class="msg"></div>
        <button id="joinConfirmBtn2" class="primary">Войти</button>
        <button id="joinCancelBtn2" class="cancel">Закрыть</button>
      </div>
    </div>`);

  const dlg = document.getElementById('joinDialog2');
  const inp = document.getElementById('joinCodeInput2');
  const msg = document.getElementById('joinMsg2');
  const btn = document.getElementById('joinConfirmBtn2');

  setTimeout(() => inp.focus(), 50);
  document.getElementById('joinCancelBtn2').addEventListener('click', () => dlg.remove());
  inp.addEventListener('keydown', e => {
    if (e.key === 'Enter') btn.click();
    if (e.key === 'Escape') dlg.remove();
  });
  btn.addEventListener('click', async () => {
    const code = inp.value.trim(); if (!code) return;
    btn.disabled = true; msg.textContent = 'Проверяем код…'; msg.className = 'msg';
    try {
      await joinByCode(code);
    } catch (e) {
      msg.textContent = '❌ ' + (e.message || 'Неверный код'); msg.className = 'msg err';
      btn.disabled = false;
    }
  });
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
