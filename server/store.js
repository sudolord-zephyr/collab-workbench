/**
 * store.js —— 轻量 JSON 持久化（MVP 替代 better-sqlite3，零原生依赖）
 * 数据结构：
 *  users:   [{name, color, role, lastSeen}]   role: 'owner'=队长 | 'member'=队员（默认 member）
 *  chat:    [{id, sender, color, time, text}]  （上限 300 条）
 *  kanban:  [{id, title, owner, col, tag}]
 *  timer:   {deadline, label, setBy, setAt} | null
 *  paste:   [{id, kind, text, imgUrl, sender, time}]  （上限 50 条）
 * 迁移兼容：历史数据无 role 字段 → 自动补为 'member'；无 lastSeen → 0。
 */
const fs = require('fs');
const path = require('path');

const COLORS = ['#e74c3c', '#f39c12', '#27ae60', '#2980b9', '#8e44ad', '#16a085', '#d35400', '#2c3e50', '#c0392b', '#7f8c8d'];

function defaultDb() {
  return { users: [], chat: [], kanban: [], timer: null, paste: [] };
}

module.exports = function createStore(dbFile) {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  let db = defaultDb();
  if (fs.existsSync(dbFile)) {
    try { db = { ...defaultDb(), ...JSON.parse(fs.readFileSync(dbFile, 'utf8')) }; } catch { db = defaultDb(); }
  }
  // 迁移：历史 users 无 role / lastSeen 时自动补齐（默认 member，兼容旧库）
  (db.users || []).forEach((u) => {
    if (u.role !== 'owner') u.role = 'member';
    if (typeof u.lastSeen !== 'number') u.lastSeen = 0;
  });
  let t = null;
  function persist() {
    clearTimeout(t);
    t = setTimeout(() => {
      try { fs.writeFileSync(dbFile, JSON.stringify(db, null, 2), 'utf8'); } catch (e) { console.error('[store] persist fail', e.message); }
    }, 300);
  }

  /** 对外成员字段（不含内部引用） */
  function publicUser(u) {
    return { name: u.name, color: u.color, role: u.role, lastSeen: u.lastSeen };
  }

  function upsertUser(name, { invisible = false } = {}) {
    let u = db.users.find((x) => x.name === name);
    if (!u) {
      // 新成员默认 role=member
      u = { name, color: COLORS[db.users.length % COLORS.length], role: 'member', lastSeen: 0 };
      db.users.push(u);
    }
    // lastSeen 展示给全队，隐身登录沿用上次公开时间。
    if (!invisible) u.lastSeen = Date.now();
    persist();
    return { name: u.name, color: u.color, role: u.role };
  }
  function getUsers() { return db.users.map(publicUser); }

  function findOwner() { return db.users.find((x) => x.role === 'owner'); }

  /** 库中无 owner 时，name 可认领为队长；首个认领生效 */
  function claimOwner(name) {
    if (findOwner()) return false;
    const u = db.users.find((x) => x.name === name);
    if (!u) return false;
    u.role = 'owner';
    persist();
    return true;
  }

  /** owner 添加队员；已存在返回 false（不覆盖角色/颜色） */
  function addMember(name) {
    if (db.users.some((x) => x.name === name)) return false;
    db.users.push({ name, color: COLORS[db.users.length % COLORS.length], role: 'member', lastSeen: 0 });
    persist();
    return true;
  }

  /** 移除队员：owner 不可被移除 */
  function removeMember(name) {
    const i = db.users.findIndex((x) => x.name === name);
    if (i < 0) return 'notfound';
    if (db.users[i].role === 'owner') return 'owner';
    db.users.splice(i, 1);
    persist();
    return 'ok';
  }

  function pushChat(msg) {
    msg.id = msg.id || `c${Date.now()}${Math.floor(Math.random() * 999)}`;
    db.chat.push(msg);
    if (db.chat.length > 300) db.chat = db.chat.slice(-300);
    persist();
    return msg;
  }
  function getChat() { return db.chat; }

  function addCard(card) {
    card.id = card.id || `k${Date.now()}${Math.floor(Math.random() * 999)}`;
    db.kanban.push(card);
    persist();
    return card;
  }
  function moveCard(id, col) {
    const c = db.kanban.find((x) => x.id === id);
    if (!c) return null;
    c.col = col;
    persist();
    return c;
  }
  function delCard(id) {
    const i = db.kanban.findIndex((x) => x.id === id);
    if (i < 0) return false;
    db.kanban.splice(i, 1);
    persist();
    return true;
  }
  function getKanban() { return db.kanban; }

  function setTimer(timer) { db.timer = timer; persist(); return db.timer; }
  function getTimer() { return db.timer; }

  function pushPaste(p) {
    p.id = p.id || `p${Date.now()}${Math.floor(Math.random() * 999)}`;
    db.paste.unshift(p);
    if (db.paste.length > 50) db.paste = db.paste.slice(0, 50);
    persist();
    return p;
  }
  function getPaste() { return db.paste; }
  function clearPaste(id) {
    db.paste = db.paste.filter((x) => x.id !== id);
    persist();
  }

  return {
    upsertUser, getUsers, claimOwner, addMember, removeMember, findOwner,
    pushChat, getChat, addCard, moveCard, delCard, getKanban, setTimer, getTimer, pushPaste, getPaste, clearPaste,
  };
};
