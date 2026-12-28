'use strict';

const statusBadge = document.getElementById('statusBadge');
const statusText = document.getElementById('statusText');
const groupCount = document.getElementById('groupCount');
const groupsList = document.getElementById('groupsList');
const configForm = document.getElementById('configForm');
const portInput = document.getElementById('portInput');
const tokenInput = document.getElementById('tokenInput');
const connectBtn = document.getElementById('connectBtn');
const disconnectBtn = document.getElementById('disconnectBtn');
const errorBox = document.getElementById('errorBox');

let inputsInitialized = false;

function renderState(state) {
  if (!state) return;

  statusBadge.classList.remove('connected', 'connecting');
  if (state.connected) {
    statusBadge.classList.add('connected');
    statusText.textContent = '已连接';
    disconnectBtn.classList.remove('hidden');
  } else if (state.connecting) {
    statusBadge.classList.add('connecting');
    statusText.textContent = '连接中';
    disconnectBtn.classList.remove('hidden');
  } else {
    statusText.textContent = '未连接';
    disconnectBtn.classList.add('hidden');
  }

  const groups = Array.isArray(state.groups) ? state.groups : [];
  groupCount.textContent = String(state.groupCount ?? groups.length);
  groupsList.innerHTML = '';
  if (groups.length > 0) {
    groupsList.classList.remove('hidden');
    for (const group of groups) {
      const li = document.createElement('li');
      const title = group.title || 'Halo';
      const count = typeof group.tabCount === 'number' ? ` (${group.tabCount})` : '';
      li.textContent = `${title}${count}`;
      groupsList.appendChild(li);
    }
  } else {
    groupsList.classList.add('hidden');
  }

  if (!inputsInitialized) {
    if (state.port) portInput.value = String(state.port);
    if (state.token) tokenInput.value = String(state.token);
    inputsInitialized = true;
  }

  if (state.lastError) {
    errorBox.textContent = state.lastError;
    errorBox.classList.remove('hidden');
  } else {
    errorBox.textContent = '';
    errorBox.classList.add('hidden');
  }
}

async function refresh() {
  try {
    const state = await chrome.runtime.sendMessage({ type: 'getState' });
    renderState(state);
  } catch (err) {
    errorBox.textContent = err && err.message ? err.message : String(err);
    errorBox.classList.remove('hidden');
  }
}

configForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const port = Number(portInput.value.trim());
  const token = tokenInput.value.trim();
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errorBox.textContent = '请输入有效端口（1-65535）';
    errorBox.classList.remove('hidden');
    return;
  }
  if (!token) {
    errorBox.textContent = '请输入认证 Token';
    errorBox.classList.remove('hidden');
    return;
  }

  connectBtn.disabled = true;
  try {
    const state = await chrome.runtime.sendMessage({
      type: 'saveConfigAndConnect',
      port,
      token,
    });
    renderState(state);
  } finally {
    connectBtn.disabled = false;
  }
});

disconnectBtn.addEventListener('click', async () => {
  disconnectBtn.disabled = true;
  try {
    const state = await chrome.runtime.sendMessage({ type: 'disconnect' });
    renderState(state);
  } finally {
    disconnectBtn.disabled = false;
  }
});

void refresh();
setInterval(() => {
  void refresh();
}, 1500);
