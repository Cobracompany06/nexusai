(() => {
  'use strict';

  const API_BASE = (window.NEXUS_CONFIG?.API_BASE_URL || 'https://nexusai-peach-phi.vercel.app').replace(/\/$/, '');
  const APP_VERSION = '2.8.3';
  const bootStartedAt = Date.now();
  const $ = (id) => document.getElementById(id);
  const EXPIRY_TIMEFRAME = { 5: 5, 10: 5, 15: 5, 30: 15, 60: 30, 120: 60, 180: 60 };
  const TIMEFRAME_LABELS = { 5: '5-second candles', 15: '15-second candles', 30: '30-second candles', 60: '1-minute candles' };
  function analysisTimeframeForExpiry(expirySeconds) {
    const result = EXPIRY_TIMEFRAME[Number(expirySeconds)];
    if (!result) throw new Error('Select a supported expiry.');
    return result;
  }
  function updateAnalysisTimeframeHint() {
    const expiry = Number($('expiryInput')?.value || 60);
    const timeframe = analysisTimeframeForExpiry(expiry);
    const target = $('analysisTimeframeHint');
    if (target) target.textContent = `Automatic analysis: ${TIMEFRAME_LABELS[timeframe]} for this ${expiry}s expiry.`;
  }
  const state = {
    token: '', user: null, authMode: 'login', forgotEmail: '', modalStep: null,
    verifiedBalance: null, accountBalance: null, accountMode: 'demo', verifiedMode: null,
    brokerVerified: false, savedBrokers: { demo: null, live: null }, eventCursor: 0,
    pollTimer: null, pollBusy: false, report: null, botStatus: 'idle',
    lastStatus: null, lastSettings: null,
    brokerVerifyPromise: null, brokerVerifyMode: null,
    savedBrokerErrors: { demo: '', live: '' },
    preferences: { sound: true, motion: true, martingaleMaxLevel: 2, accountMode: 'demo' },
  };

  let secureStorage = null;
  let audioContext = null;

  function toast(message) {
    const el = $('toast');
    if (!el) return;
    el.textContent = message;
    el.classList.add('show');
    window.clearTimeout(toast.timer);
    toast.timer = window.setTimeout(() => el.classList.remove('show'), 3300);
  }

  function initSecureStorage() {
    return new Promise((resolve) => {
      try {
        if (!window.cordova?.plugins?.SecureStorage) return resolve(false);
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
        secureStorage = new window.cordova.plugins.SecureStorage(
          () => finish(true),
          (error) => { secureStorage = null; console.warn('Secure storage unavailable', error); finish(false); },
          'nexus_mask_private_vault'
        );
        window.setTimeout(() => finish(false), 1100);
      } catch (error) {
        secureStorage = null;
        console.warn('Secure storage initialization failed', error);
        resolve(false);
      }
    });
  }

  function secureGet(key) {
    return new Promise((resolve) => {
      if (!secureStorage) return resolve(null);
      let settled = false;
      const finish = (value) => { if (!settled) { settled = true; window.clearTimeout(timer); resolve(value); } };
      const timer = window.setTimeout(() => finish(null), 2500);
      try { secureStorage.get((value) => finish(value), () => finish(null), key); }
      catch (_) { finish(null); }
    });
  }

  function secureSet(key, value) {
    return new Promise((resolve, reject) => {
      if (!secureStorage) return reject(new Error('Android secure storage is unavailable.'));
      let settled = false;
      const finish = (ok, error) => {
        if (settled) return;
        settled = true; window.clearTimeout(timer);
        if (ok) resolve(true); else reject(error instanceof Error ? error : new Error(String(error || 'Secure storage failed.')));
      };
      const timer = window.setTimeout(() => finish(false, new Error('Android secure storage did not respond.')), 2500);
      try { secureStorage.set(() => finish(true), (error) => finish(false, error), key, String(value)); }
      catch (error) { finish(false, error); }
    });
  }

  function secureRemove(key) {
    return new Promise((resolve) => {
      if (!secureStorage) return resolve(false);
      let settled = false;
      const finish = (ok) => { if (!settled) { settled = true; window.clearTimeout(timer); resolve(ok); } };
      const timer = window.setTimeout(() => finish(false), 1200);
      try { secureStorage.remove(() => finish(true), () => finish(false), key); }
      catch (_) { finish(false); }
    });
  }

  async function loadBrokerConnections() {
    // The backend owns the live authenticated broker WebSocket in RAM. The phone
    // never stores the Pocket Option SSID; this endpoint returns metadata only.
    const result = await api('/api/bot/connections');
    const normalized = { demo: null, live: null };
    for (const mode of ['demo', 'live']) {
      const connection = result.connections?.[mode];
      if (connection?.connected === true) {
        normalized[mode] = {
          mode,
          connected: true,
          balance: Number(connection.balance),
          connected_at: connection.connected_at || null,
        };
        state.savedBrokerErrors[mode] = '';
      } else {
        state.savedBrokerErrors[mode] = connection?.needs_relink
          ? 'The backend broker connection ended. Link this account again in Settings.'
          : '';
      }
    }
    state.savedBrokers = normalized;
    const preferred = savedBrokerFor(state.accountMode) ? state.accountMode
      : (['demo', 'live'].find((mode) => savedBrokerFor(mode)) || state.accountMode);
    state.accountMode = preferred;
    state.preferences.accountMode = preferred;
    state.brokerVerified = Boolean(savedBrokerFor(preferred));
    state.verifiedMode = state.brokerVerified ? preferred : null;
    const balance = savedBrokerFor(preferred)?.balance;
    if (Number.isFinite(balance)) {
      state.accountBalance = balance;
      state.verifiedBalance = balance;
      if ($('homeBalance')) $('homeBalance').textContent = formatAccountBalance(balance);
    }
    return normalized;
  }

  function savedBrokerFor(mode = state.accountMode) {
    const connection = state.savedBrokers?.[mode];
    return connection?.connected === true ? connection : null;
  }

  async function clearSavedBroker() {
    try {
      if (state.token) await api('/api/bot/forget', { method: 'POST' });
    } catch (error) {
      toast(error.message);
      return false;
    }
    state.savedBrokers = { demo: null, live: null };
    state.brokerVerified = false;
    state.verifiedMode = null;
    state.savedBrokerErrors = { demo: '', live: '' };
    state.accountBalance = null;
    state.verifiedBalance = null;
    return true;
  }

  async function removeLegacyBrokerVaultEntries() {
    // Prior app versions incorrectly cached raw broker SSIDs on-device.
    // Purge those keys. SecureStorage remains enabled for the Nexus sign-in token only.
    const oldBrokerKeys = [
      'broker_ssid_demo', 'broker_owner_demo', 'broker_ssid_live', 'broker_owner_live',
      'broker_ssid', 'broker_owner', 'broker_mode',
    ];
    await Promise.all(oldBrokerKeys.map(secureRemove));
  }


  async function persistToken(token) {
    if (secureStorage) {
      try {
        await secureSet('auth_token', token);
        sessionStorage.removeItem('nexus_token');
        return true;
      } catch (error) {
        console.warn('Could not persist sign-in token', error);
      }
    }
    sessionStorage.setItem('nexus_token', token);
    return false;
  }

  function loadPreferences() {
    try {
      const saved = JSON.parse(localStorage.getItem('nexus_preferences') || '{}');
      const savedLevel = Number(saved.martingaleMaxLevel);
      state.preferences = {
        sound: saved.sound !== false,
        motion: saved.motion !== false,
        martingaleMaxLevel: Number.isInteger(savedLevel) ? Math.max(0, Math.min(10, savedLevel)) : 2,
        accountMode: ['demo', 'live'].includes(String(saved.accountMode).toLowerCase()) ? String(saved.accountMode).toLowerCase() : 'demo',
      };
      state.accountMode = state.preferences.accountMode;
    } catch (_) { /* Keep safe defaults. */ }
    applyPreferences();
  }

  function savePreferences() {
    localStorage.setItem('nexus_preferences', JSON.stringify(state.preferences));
    applyPreferences();
  }

  function applyPreferences() {
    document.body.classList.toggle('no-motion', !state.preferences.motion);
  }

  function playSound(kind = 'tap') {
    if (!state.preferences.sound) return;
    try {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtor) return;
      audioContext = audioContext || new AudioCtor();
      if (audioContext.state === 'suspended') audioContext.resume();
      const presets = {
        tap: [520, 0.055, 'sine'], success: [740, 0.12, 'triangle'],
        warning: [250, 0.14, 'sawtooth'], error: [160, 0.2, 'square'],
      };
      const [frequency, duration, wave] = presets[kind] || presets.tap;
      const oscillator = audioContext.createOscillator();
      const gain = audioContext.createGain();
      oscillator.type = wave;
      oscillator.frequency.setValueAtTime(frequency, audioContext.currentTime);
      gain.gain.setValueAtTime(0.0001, audioContext.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.07, audioContext.currentTime + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, audioContext.currentTime + duration);
      oscillator.connect(gain); gain.connect(audioContext.destination);
      oscillator.start(); oscillator.stop(audioContext.currentTime + duration + 0.02);
      if (kind === 'success' && navigator.vibrate) navigator.vibrate(30);
    } catch (error) { console.debug('Audio unavailable', error); }
  }

  async function api(path, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    let response;
    try {
      response = await fetch(`${API_BASE}${path}`, {
        method: options.method || 'GET', headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
    } catch (error) {
      throw new Error(`Cannot reach Nexus server at ${API_BASE}. Check the backend and API_BASE_URL.`);
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.detail || `Request failed (${response.status})`);
    return data;
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function passwordPolicyIssue(password, email = '') {
    if (password.length < 12) return 'Use at least 12 characters.';
    if (!/[a-z]/.test(password)) return 'Add at least one lowercase letter.';
    if (!/[A-Z]/.test(password)) return 'Add at least one uppercase letter.';
    if (!/[0-9]/.test(password)) return 'Add at least one number.';
    if (!/[^A-Za-z0-9\s]/.test(password)) return 'Add at least one symbol, such as !, @ or #.';
    const compact = password.toLowerCase().replace(/\s/g, '');
    if (['password123!', 'password1234!', 'qwerty123456!', 'letmein123456!', 'welcome12345!'].includes(compact)) return 'Choose a less common password.';
    const localPart = String(email).split('@')[0].toLowerCase();
    if (localPart.length >= 4 && password.toLowerCase().includes(localPart)) return 'Do not include your email name in your password.';
    return '';
  }

  function updatePasswordStrength(password, email, barId = 'passwordStrengthBar', textId = 'passwordStrengthText') {
    const bar = $(barId), label = $(textId);
    if (!bar || !label) return;
    const tests = [password.length >= 12, /[a-z]/.test(password), /[A-Z]/.test(password), /[0-9]/.test(password), /[^A-Za-z0-9\s]/.test(password)];
    const score = tests.filter(Boolean).length;
    bar.style.width = `${score * 20}%`;
    bar.classList.toggle('strength-ready', score === 5 && !passwordPolicyIssue(password, email));
    const issue = password ? passwordPolicyIssue(password, email) : '12+ characters · uppercase · lowercase · number · symbol';
    label.textContent = issue || 'Strong password requirements met.';
    label.classList.toggle('strength-ready-text', !issue && Boolean(password));
  }

  function setAuthMode(mode) {
    state.authMode = mode;
    $('authTabs').classList.remove('hidden');
    $('authForm').classList.remove('hidden');
    $('forgotPasswordPanel').classList.add('hidden');
    $('authSecurity').classList.remove('hidden');
    $('loginTab').classList.toggle('active', mode === 'login');
    $('signupTab').classList.toggle('active', mode === 'signup');
    $('authSubmit').innerHTML = mode === 'login' ? 'ENTER THE GRID <span>↗</span>' : 'CREATE YOUR ACCESS <span>↗</span>';
    $('authPassword').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
    $('authPassword').minLength = mode === 'login' ? 1 : 12;
    $('authPassword').placeholder = mode === 'login' ? 'Enter your password' : 'Create a strong password';
    $('authPasswordConfirmWrap').classList.toggle('hidden', mode === 'login');
    $('passwordStrength').classList.toggle('hidden', mode === 'login');
    $('forgotPasswordButton').classList.toggle('hidden', mode !== 'login');
    $('authMessage').textContent = mode === 'signup' ? 'At least 12 characters, uppercase, lowercase, a number and a symbol.' : '';
    $('authMessage').classList.remove('success');
    $('authPasswordConfirm').value = '';
    updatePasswordStrength($('authPassword').value, $('authEmail').value);
  }

  async function submitAuth(event) {
    event.preventDefault();
    const email = $('authEmail').value.trim();
    const password = $('authPassword').value;
    const msg = $('authMessage');
    if (state.authMode === 'signup') {
      const issue = passwordPolicyIssue(password, email);
      if (issue) { msg.textContent = issue; playSound('warning'); return; }
      if (password !== $('authPasswordConfirm').value) { msg.textContent = 'Your password confirmation does not match.'; playSound('warning'); return; }
    }
    msg.classList.remove('success');
    msg.textContent = 'Authenticating…';
    $('authSubmit').disabled = true;
    try {
      const result = await api(`/api/auth/${state.authMode === 'login' ? 'login' : 'signup'}`, {
        method: 'POST', body: { email, password },
      });
      state.token = result.token;
      state.user = result.user;
      const persisted = await persistToken(state.token);
      $('authPassword').value = '';
      $('authPasswordConfirm').value = '';
      await showApp();
      playSound('success');
      toast(persisted ? `Welcome back, ${result.user.email}` : 'Signed in. Persistent sign-in requires Android secure storage and a device screen lock.');
    } catch (error) {
      msg.textContent = error.message;
      playSound('error');
    } finally {
      $('authSubmit').disabled = false;
    }
  }

  function openForgotPassword() {
    state.forgotEmail = $('authEmail').value.trim();
    $('forgotEmail').value = state.forgotEmail;
    $('authTabs').classList.add('hidden');
    $('authForm').classList.add('hidden');
    $('authSecurity').classList.add('hidden');
    $('forgotPasswordPanel').classList.remove('hidden');
    $('forgotRequestForm').classList.remove('hidden');
    $('forgotResetForm').classList.add('hidden');
    $('forgotRequestMessage').textContent = '';
    $('forgotResetMessage').textContent = '';
  }

  function closeForgotPassword() {
    $('forgotPasswordPanel').classList.add('hidden');
    $('authTabs').classList.remove('hidden');
    $('authForm').classList.remove('hidden');
    $('authSecurity').classList.remove('hidden');
    setAuthMode('login');
  }

  async function requestPasswordOtp(event) {
    event.preventDefault();
    const email = $('forgotEmail').value.trim();
    const msg = $('forgotRequestMessage');
    const button = $('forgotRequestSubmit');
    msg.classList.remove('success');
    msg.textContent = 'Sending verification code…';
    button.disabled = true;
    try {
      const result = await api('/api/auth/forgot-password', { method: 'POST', body: { email } });
      state.forgotEmail = email;
      $('forgotResetEmail').textContent = email;
      $('forgotRequestForm').classList.add('hidden');
      $('forgotResetForm').classList.remove('hidden');
      $('forgotResetMessage').textContent = result.message || 'Check your registered email for the six-digit code.';
      $('forgotResetMessage').classList.add('success');
    } catch (error) {
      msg.textContent = error.message;
      playSound('error');
    } finally {
      button.disabled = false;
    }
  }

  async function resetPassword(event) {
    event.preventDefault();
    const password = $('forgotNewPassword').value;
    const confirmation = $('forgotConfirmPassword').value;
    const msg = $('forgotResetMessage');
    const issue = passwordPolicyIssue(password, state.forgotEmail);
    if (issue) { msg.textContent = issue; playSound('warning'); return; }
    if (password !== confirmation) { msg.textContent = 'Your new password confirmation does not match.'; playSound('warning'); return; }
    const button = $('forgotResetSubmit');
    button.disabled = true;
    msg.classList.remove('success');
    msg.textContent = 'Verifying code and updating password…';
    try {
      const result = await api('/api/auth/reset-password', {
        method: 'POST', body: { email: state.forgotEmail, otp: $('forgotOtp').value.trim(), new_password: password },
      });
      $('authEmail').value = state.forgotEmail;
      $('authPassword').value = '';
      $('forgotOtp').value = '';
      $('forgotNewPassword').value = '';
      $('forgotConfirmPassword').value = '';
      closeForgotPassword();
      $('authMessage').textContent = result.message || 'Password reset. Sign in with your new password.';
      $('authMessage').classList.add('success');
      playSound('success');
    } catch (error) {
      msg.textContent = error.message;
      playSound('error');
    } finally {
      button.disabled = false;
    }
  }

  async function resendPasswordOtp() {
    const msg = $('forgotResetMessage');
    try {
      const result = await api('/api/auth/forgot-password', { method: 'POST', body: { email: state.forgotEmail } });
      msg.textContent = result.message || 'If eligible, a new code will be sent. Codes are limited to one request per minute.';
      msg.classList.add('success');
    } catch (error) {
      msg.textContent = error.message;
      msg.classList.remove('success');
    }
  }

  function showAuth() {
    $('authView').classList.remove('hidden');
    $('appView').classList.add('hidden');
    closeModal();
  }

  async function showApp() {
    $('authView').classList.add('hidden');
    $('appView').classList.remove('hidden');
    try {
      const me = await api('/api/auth/me');
      state.user = me.user;
    } catch (error) {
      await signOut(true);
      return;
    }
    try {
      await loadBrokerConnections();
    } catch (error) {
      state.savedBrokers = { demo: null, live: null };
      console.info('Broker connection status unavailable:', error.message);
    }
    await refreshHomeStatus();
    if (!['starting', 'running', 'stopping'].includes(state.botStatus)) {
      updateModeChip(state.accountMode);
    }
  }

  async function signOut(expired = false) {
    if (['starting', 'running', 'stopping'].includes(state.botStatus)) {
      toast('Stop the active session before signing out.');
      return;
    }
    state.token = '';
    state.user = null;
    state.report = null;
    state.accountBalance = null;
    state.verifiedBalance = null;
    state.brokerVerified = false;
    await secureRemove('auth_token');
    sessionStorage.removeItem('nexus_token');
    stopPolling(); showAuth();
    $('authPassword').value = '';
    toast(expired ? 'Your Nexus sign-in expired. The broker connection remains in backend memory while the server stays running.' : 'Signed out. The broker connection remains in backend memory until you disconnect it or the server stops.');
  }

  function openModal(step) {
    state.modalStep = step;
    $('modalBackdrop').classList.remove('hidden');
    renderModal();
  }

  function closeModal() {
    $('modalBackdrop').classList.add('hidden');
    state.modalStep = null;
  }

  function setModalHeading(kicker, title) {
    $('modalKicker').textContent = kicker;
    $('modalTitle').textContent = title;
  }

  function updateSteps(active) {
    const items = $('stepTrack').querySelectorAll('.step');
    items.forEach((item, index) => {
      item.classList.toggle('active', index === active);
      item.classList.toggle('done', index < active);
    });
    $('stepTrack').classList.toggle('hidden', active === 3);
  }

  function renderModal() {
    if (!state.modalStep) return;
    if (state.modalStep === 'restore') renderRestore();
    if (state.modalStep === 'connect') renderConnect();
    if (state.modalStep === 'settings') renderSettings();
    if (state.modalStep === 'session') renderSession();
    if (state.modalStep === 'report') renderReport();
    if (state.modalStep === 'account') renderAccount();
  }

  function renderRestore() {
    setModalHeading('SECURE CONNECTION', 'Restoring saved account');
    updateSteps(0);
    $('modalContent').innerHTML = `
      <div class="restore-panel">
        <div class="restore-spinner" aria-hidden="true"><i></i><i></i><i></i></div>
        <strong>RECONNECTING SECURELY</strong>
        <p>Your saved ${escapeHtml(String(state.accountMode).toUpperCase())} connection is being verified. You do not need to paste the SSID again.</p>
        <small>THE BROKER MUST CONFIRM THE SAVED SESSION BEFORE SETTINGS OPEN</small>
      </div>`;
  }

  function renderConnect() {
    const mode = state.accountMode;
    const savedForUser = Boolean(savedBrokerFor(mode));
    setModalHeading('BROKER AUTHENTICATION', 'Link your Pocket Option account');
    updateSteps(0);
    $('modalContent').innerHTML = `
      <p class="modal-intro">Link an account only once. The backend keeps the authenticated broker connection alive between sessions. If you later switch account mode, link that mode from Settings.</p>
      <div class="mode-options">
        <label class="mode-choice ${mode === 'demo' ? 'selected' : ''}" data-mode="demo"><input type="radio" name="accountMode" value="demo" ${mode === 'demo' ? 'checked' : ''}><span class="mode-choice-icon">D</span><span><strong>DEMO MODE</strong><small>Practice account · no real funds</small></span><b>${mode === 'demo' ? 'SELECTED' : 'SELECT'}</b></label>
        <label class="mode-choice ${mode === 'live' ? 'selected live-choice' : ''}" data-mode="live"><input type="radio" name="accountMode" value="live" ${mode === 'live' ? 'checked' : ''}><span class="mode-choice-icon">L</span><span><strong>LIVE MODE</strong><small>Real account · real funds at risk</small></span><b>${mode === 'live' ? 'SELECTED' : 'SELECT'}</b></label>
      </div>
      <form id="connectForm">
        <label class="field-label ssid-field">Pocket Option SSID
          <input class="field-control" id="ssidInput" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required minlength="8" placeholder="Paste your SSID here" ${savedForUser ? 'value=""' : ''}>
          <button class="toggle-secret" id="toggleSsid" type="button">SHOW</button>
          <small class="field-hint" id="ssidHint">The SSID is sent once to the backend to establish the authenticated broker connection. The phone does not save the SSID; the live client stays in backend memory between sessions.</small>
        </label>
        ${savedForUser ? '<div class="settings-summary"><span>This account already has a backend connection.</span><strong>CONNECTED</strong></div>' : ''}
        ${state.savedBrokerErrors[mode] ? `<div class="warning-note"><span>!</span><div>${escapeHtml(state.savedBrokerErrors[mode])}</div></div>` : ''}
        <div class="warning-note"><span>⚠</span><div>BinaryOptionsToolsV2 is an unofficial third-party integration, not a broker-certified SDK. Confirm the selected account carefully. Live mode can place real-money orders and lose funds.</div></div>
        <p id="connectMessage" class="form-message" aria-live="polite"></p>
        <div class="modal-actions"><button type="button" class="secondary-button" id="connectCancel">CANCEL</button><button type="submit" class="primary-button" id="verifyButton">VERIFY ACCOUNT ↗</button></div>
      </form>`;

    document.querySelectorAll('[name="accountMode"]').forEach((radio) => radio.addEventListener('change', () => {
      state.accountMode = radio.value;
      state.preferences.accountMode = state.accountMode;
      savePreferences();
      document.querySelectorAll('.mode-choice').forEach((card) => {
        const selected = card.dataset.mode === state.accountMode;
        card.classList.toggle('selected', selected);
        card.classList.toggle('live-choice', selected && state.accountMode === 'live');
        card.querySelector('b').textContent = selected ? 'SELECTED' : 'SELECT';
      });
      $('modalTitle').textContent = state.accountMode === 'live' ? 'Link live account' : 'Link demo account';
    }));
    $('toggleSsid').addEventListener('click', () => {
      const input = $('ssidInput');
      input.type = input.type === 'password' ? 'text' : 'password';
      $('toggleSsid').textContent = input.type === 'password' ? 'SHOW' : 'HIDE';
    });
    $('connectCancel').addEventListener('click', closeModal);
    $('connectForm').addEventListener('submit', verifySsid);
  }

  async function verifyBrokerCredentials(ssid, mode, _unusedPersist = false, _unusedSilent = false) {
    const result = await api('/api/bot/verify', { method: 'POST', body: { mode, ssid } });
    const selectedMode = $('sessionModeInput')?.value || state.accountMode;
    const isStillSelected = selectedMode === mode;
    state.savedBrokers[mode] = {
      mode,
      connected: result.connected === true,
      balance: Number(result.balance),
      connected_at: new Date().toISOString(),
    };
    state.savedBrokerErrors[mode] = '';
    if (isStillSelected) {
      state.accountMode = mode;
      state.preferences.accountMode = mode;
      state.verifiedMode = mode;
      state.verifiedBalance = Number(result.balance);
      state.accountBalance = Number(result.balance);
      state.brokerVerified = result.connected === true;
      $('homeBalance').textContent = formatAccountBalance(state.accountBalance);
      updateModeChip(mode);
      savePreferences();
      updateSettingsConnectionStatus(mode, 'verified');
    }
    return result;
  }

  async function verifySsid(event) {
    event.preventDefault();
    const ssid = $('ssidInput').value.trim();
    const mode = document.querySelector('[name="accountMode"]:checked')?.value || 'demo';
    const message = $('connectMessage');
    const button = $('verifyButton');
    if (!ssid) return;
    state.accountMode = mode;
    button.disabled = true;
    button.textContent = 'CONNECTING…';
    message.textContent = `Establishing the ${mode.toUpperCase()} broker connection…`;
    message.classList.remove('success');
    try {
      const result = await verifyBrokerCredentials(ssid, mode, false, false);
      $('ssidInput').value = '';
      state.modalStep = 'settings';
      renderModal();
      playSound('success');
      toast(`${result.mode} connection established. New sessions will reuse this backend connection.`);
    } catch (error) {
      message.textContent = error.message;
      button.disabled = false;
      button.textContent = 'CONNECT ACCOUNT ↗';
      playSound('error');
    }
  }

  async function autoVerifySavedBroker(mode = state.accountMode) {
    // Compatibility name retained for callers. This only checks backend-owned
    // connection metadata; it never reads a saved SSID or reconnects automatically.
    try {
      await loadBrokerConnections();
      return Boolean(savedBrokerFor(mode));
    } catch (error) {
      state.savedBrokerErrors[mode] = error.message;
      return false;
    }
  }

  async function ensureBrokerVerified(mode = state.accountMode) {
    if (savedBrokerFor(mode)) return true;
    return await autoVerifySavedBroker(mode);
  }


  function updateSettingsConnectionStatus(mode, status, detail = '') {
    const badge = $('brokerConnectionStatus');
    const panel = $('modeCredentialPanel');
    const message = $('modeCredentialMessage');
    if (badge) {
      const labels = { verified: `${mode.toUpperCase()} BROKER CONNECTION ACTIVE`, checking: `CHECKING ${mode.toUpperCase()} BACKEND CONNECTION…`, missing: `${mode.toUpperCase()} ACCOUNT NOT CONNECTED`, expired: `${mode.toUpperCase()} CONNECTION ENDED · RELINK IN SETTINGS` };
      badge.textContent = labels[status] || `${mode.toUpperCase()} ACCOUNT`;
      badge.dataset.state = status;
    }
    if (panel) panel.classList.toggle('hidden', status === 'verified' || status === 'checking');
    if (message && detail) message.textContent = detail;
  }

  async function verifyModeCredentialFromSettings() {
    const input = $('settingsSsidInput');
    const button = $('verifyModeSsidButton');
    const message = $('modeCredentialMessage');
    const ssid = input?.value.trim();
    const mode = state.accountMode;
    if (!ssid) { if (message) message.textContent = 'Paste the full AUTH SSID to link this account mode once.'; return; }
    button.disabled = true;
    button.textContent = 'VERIFYING…';
    if (message) message.textContent = `Connecting your ${mode.toUpperCase()} broker session in backend memory…`;
    try {
      const result = await verifyBrokerCredentials(ssid, mode, false, false);
      input.value = '';
      if (state.accountMode === mode) updateSettingsConnectionStatus(mode, 'verified');
      toast(`${result.mode} broker connection established. Future sessions reuse this live backend connection.`);
      playSound('success');
    } catch (error) {
      if (message) message.textContent = error.message;
      updateSettingsConnectionStatus(mode, 'expired', error.message);
      playSound('error');
    } finally {
      button.disabled = false;
      button.textContent = 'CONNECT ACCOUNT';
    }
  }

  function renderSettings() {
    setModalHeading('SESSION PARAMETERS', `Configure ${state.accountMode.toUpperCase()} session`);
    updateSteps(1);
    const mode = state.accountMode;
    const savedForMode = savedBrokerFor(mode);
    const modeBalance = savedForMode?.balance ?? (state.verifiedMode === mode ? state.verifiedBalance : null);
    const balanceLabel = modeBalance == null ? `${mode.toUpperCase()} account balance unavailable` : `Verified balance: ${formatAccountBalance(modeBalance)}`;
    const maxLevel = state.lastSettings?.martingale_max_level ?? state.preferences.martingaleMaxLevel;
    const isLive = mode === 'live';
    const isVerified = Boolean(savedForMode);
    const needsCredential = !savedForMode;
    const credentialStatus = isVerified ? `${mode.toUpperCase()} BROKER CONNECTION ACTIVE` : `${mode.toUpperCase()} ACCOUNT NOT CONNECTED`;
    $('modalContent').innerHTML = `
      <p class="modal-intro">Configure your session below. New sessions reuse the authenticated backend broker connection; no SSID is requested again. Switch DEMO/LIVE here. To link a different mode, paste its SSID in the connection panel below.</p>
      <section class="settings-section settings-mode-section" aria-labelledby="accountModeHeading">
        <div class="settings-section-heading"><span class="settings-section-index">01</span><div><strong id="accountModeHeading">ACCOUNT MODE</strong><small>Choose which linked broker account to use</small></div></div>
        <div class="settings-mode-row">
          <label class="field-label">BROKER ENVIRONMENT
            <select class="field-control" id="sessionModeInput"><option value="demo" ${mode === 'demo' ? 'selected' : ''}>DEMO ACCOUNT</option><option value="live" ${mode === 'live' ? 'selected' : ''}>LIVE ACCOUNT</option></select>
          </label>
          <div class="connection-status" id="brokerConnectionStatus" data-state="${isVerified ? 'verified' : 'missing'}">${credentialStatus}</div>
        </div>
      </section>
      <section class="settings-section settings-connection-section" aria-labelledby="brokerConnectionHeading">
        <div class="settings-section-heading"><span class="settings-section-index">02</span><div><strong id="brokerConnectionHeading">BROKER CONNECTION</strong><small>Connect once; reuse the backend link for future sessions</small></div></div>
        <div id="modeCredentialPanel" class="inline-credential-panel ${needsCredential ? '' : 'hidden'}">
          <strong>${savedForMode ? `RELINK ${mode.toUpperCase()} CONNECTION` : `CONNECT ${mode.toUpperCase()} ACCOUNT`}</strong>
          <p>${savedForMode ? 'The backend broker connection ended or was rejected. Paste a fresh AUTH message only if the broker connection must be replaced.' : 'Paste this account mode’s full AUTH SSID once. The backend uses it to create an authenticated broker client and keeps that connection in memory between trading sessions. The SSID is not saved on your phone or written to disk.'}</p>
          <label class="field-label">Pocket Option SSID<input class="field-control" id="settingsSsidInput" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Paste the full AUTH message"></label>
          <button type="button" class="secondary-button" id="verifyModeSsidButton">CONNECT ACCOUNT</button>
          <p class="form-message" id="modeCredentialMessage" aria-live="polite">${escapeHtml(state.savedBrokerErrors[mode] || '')}</p>
        </div>
        <div class="settings-summary"><span>${escapeHtml(balanceLabel)}</span><strong>${isVerified ? (isLive ? 'LIVE CONNECTION ACTIVE' : 'DEMO CONNECTION ACTIVE') : 'NO BROKER CONNECTION'}</strong></div>
        ${isVerified ? `<button type="button" class="inline-link-button" id="replaceModeSsidButton">REPLACE / RELINK ${mode.toUpperCase()} ACCOUNT</button>` : ''}
      </section>
      <form id="settingsForm" class="settings-form">
        <section class="settings-section settings-trade-section" aria-labelledby="tradeSettingsHeading">
          <div class="settings-section-heading"><span class="settings-section-index">03</span><div><strong id="tradeSettingsHeading">TRADE PARAMETERS</strong><small>Expiry and market qualification</small></div></div>
          <div class="settings-grid settings-grid-trade">
            <label class="field-label">Trade expiry<select class="field-control" id="expiryInput">
              <option value="5">5 seconds</option><option value="10">10 seconds</option><option value="15">15 seconds</option>
              <option value="30">30 seconds</option><option value="60" selected>1 minute</option><option value="120">2 minutes</option><option value="180">3 minutes</option>
            </select><small id="analysisTimeframeHint">Automatic analysis timeframe</small></label>
            <label class="field-label">Minimum payout %<input class="field-control" id="payoutInput" type="number" min="1" max="200" step="1" value="92" required><small>Assets below this are skipped</small></label>
          </div>
        </section>
        <section class="settings-section settings-risk-section" aria-labelledby="riskSettingsHeading">
          <div class="settings-section-heading"><span class="settings-section-index">04</span><div><strong id="riskSettingsHeading">RISK &amp; STAKE MANAGEMENT</strong><small>Set trade size and session boundaries</small></div></div>
          <div class="settings-grid settings-grid-risk">
            <label class="field-label">Base stake<input class="field-control" id="stakeInput" type="number" min="0.01" step="0.01" value="1" required><small>Starting amount per trade</small></label>
            <label class="field-label">Session take-profit<input class="field-control" id="tpInput" type="number" min="0.01" step="0.01" value="10" required></label>
            <label class="field-label">Session stop-loss<input class="field-control" id="slInput" type="number" min="0.01" step="0.01" value="10" required></label>
            <label class="field-label">Maximum trades<input class="field-control" id="maxTradesInput" type="number" min="1" max="${isLive ? '100' : '10000'}" step="1" value="10" required><small>Per-session hard cap</small></label>
            <label class="field-label">Martingale recovery levels<input class="field-control" id="martingaleInput" type="number" inputmode="numeric" min="0" max="10" step="1" value="${maxLevel}" required><small id="martingaleHint">Choose 0–10 recovery levels. The server checks the full ladder against your stop-loss and balance.</small></label>
          </div>
        </section>
        ${isLive ? '<label class="live-ack"><input type="checkbox" id="liveConfirm"><span><strong>I understand this is live trading.</strong><small>Orders can use real funds and losses can occur quickly. I have checked the account, stake, take-profit and stop-loss.</small></span></label><div class="warning-note"><span>!</span><div>Live safeguards: session stop-loss is capped at 10% of verified balance, maximum 100 trades, and the selected full Martingale ladder must fit within the stop-loss budget.</div></div>' : '<div class="warning-note"><span>⚠</span><div>Martingale doubles the stake after losses. The total selected ladder exposure must fit inside the session stop-loss. Session TP/SL are not broker-side contract stop orders.</div></div>'}
        <p id="settingsMessage" class="form-message" aria-live="polite"></p>
        <div class="modal-actions"><button type="button" class="secondary-button" id="settingsClose">CLOSE SETTINGS</button><button type="submit" class="primary-button" id="startButton">START ${isLive ? 'LIVE' : 'DEMO'} SESSION ↗</button></div>
      </form>`;
    if (state.lastSettings) {
      for (const [id, key] of [['expiryInput','expiry_seconds'],['stakeInput','stake'],['payoutInput','min_payout'],['tpInput','take_profit'],['slInput','stop_loss'],['maxTradesInput','max_trades']]) {
        if (state.lastSettings[key] !== undefined && $(id)) $(id).value = state.lastSettings[key];
      }
      if (state.lastSettings.martingale_max_level !== undefined) $('martingaleInput').value = String(state.lastSettings.martingale_max_level);
    }
    $('settingsClose').addEventListener('click', closeModal);
    $('replaceModeSsidButton')?.addEventListener('click', () => {
      const panel = $('modeCredentialPanel');
      panel?.classList.remove('hidden');
      $('settingsSsidInput')?.focus();
    });
    $('sessionModeInput').addEventListener('change', async (event) => {
      captureSettingsInputs();
      state.accountMode = event.target.value;
      state.preferences.accountMode = state.accountMode;
      updateModeChip(state.accountMode);
      const connected = savedBrokerFor(state.accountMode);
      state.brokerVerified = Boolean(connected);
      state.verifiedMode = connected ? state.accountMode : null;
      if (connected && Number.isFinite(connected.balance)) {
        state.verifiedBalance = connected.balance;
        state.accountBalance = connected.balance;
      }
      savePreferences();
      renderSettings();
      updateSettingsConnectionStatus(state.accountMode, connected ? 'verified' : 'missing', state.savedBrokerErrors[state.accountMode]);
    });
    $('verifyModeSsidButton')?.addEventListener('click', verifyModeCredentialFromSettings);
    $('expiryInput').addEventListener('change', updateAnalysisTimeframeHint);
    updateAnalysisTimeframeHint();
    $('martingaleInput').addEventListener('input', updateMartingaleHint);
    $('stakeInput').addEventListener('input', updateMartingaleHint);
    updateMartingaleHint();
    $('settingsForm').addEventListener('submit', startBot);
  }

  function captureSettingsInputs() {
    if (!$('expiryInput')) return;
    state.lastSettings = {
      ...(state.lastSettings || {}),
      expiry_seconds: Number($('expiryInput').value),
      stake: Number($('stakeInput').value),
      min_payout: Number($('payoutInput').value),
      take_profit: Number($('tpInput').value),
      stop_loss: Number($('slInput').value),
      max_trades: Number($('maxTradesInput').value),
      martingale_max_level: Number($('martingaleInput').value),
    };
  }

  function updateMartingaleHint() {
    const levelInput = $('martingaleInput');
    const stakeInput = $('stakeInput');
    const hint = $('martingaleHint');
    if (!levelInput || !stakeInput || !hint) return;
    const levels = Number(levelInput.value);
    const stake = Number(stakeInput.value);
    if (!Number.isInteger(levels) || levels < 0 || levels > 10 || !Number.isFinite(stake) || stake <= 0) {
      hint.textContent = 'Enter a whole number from 0 to 10. The full ladder must fit the stop-loss and available balance.';
      return;
    }
    const total = stake * (2 ** (levels + 1) - 1);
    hint.textContent = levels === 0
      ? `Martingale disabled · one base stake of ${total.toFixed(2)}.`
      : `${levels} recovery level(s) · maximum ladder exposure ${total.toFixed(2)} before broker payout effects.`;
  }

  async function startBot(event) {
    event.preventDefault();
    const mode = state.accountMode;
    const martingaleLevel = Number($('martingaleInput').value);
    const payload = {
      mode,
      live_confirmed: mode === 'live' && $('liveConfirm')?.checked === true,
      timeframe_seconds: analysisTimeframeForExpiry(Number($('expiryInput').value)),
      expiry_seconds: Number($('expiryInput').value),
      stake: Number($('stakeInput').value),
      min_payout: Number($('payoutInput').value),
      take_profit: Number($('tpInput').value),
      stop_loss: Number($('slInput').value),
      max_trades: Number($('maxTradesInput').value),
      martingale_max_level: martingaleLevel,
    };
    const message = $('settingsMessage');
    const button = $('startButton');
    if (mode === 'live' && !payload.live_confirmed) {
      message.textContent = 'Confirm the live-trading acknowledgement before starting.';
      return;
    }
    if (![payload.stake, payload.min_payout, payload.take_profit, payload.stop_loss, payload.max_trades].every(Number.isFinite)) {
      message.textContent = 'Enter valid numeric settings.'; return;
    }
    if (!Number.isInteger(martingaleLevel) || martingaleLevel < 0 || martingaleLevel > 10) {
      message.textContent = 'Martingale recovery levels must be a whole number from 0 to 10.'; return;
    }
    const fullLadderExposure = payload.stake * (2 ** (martingaleLevel + 1) - 1);
    if (payload.stake > payload.stop_loss || fullLadderExposure > payload.stop_loss + 1e-9) {
      message.textContent = `The full Martingale ladder exposure (${fullLadderExposure.toFixed(2)}) must fit inside session stop-loss.`; return;
    }
    button.disabled = true;
    button.textContent = 'CHECKING CONNECTION…';
    try {
      await loadBrokerConnections();
      if (!savedBrokerFor(mode)) {
        updateSettingsConnectionStatus(mode, state.savedBrokerErrors[mode] ? 'expired' : 'missing', state.savedBrokerErrors[mode] || 'Connect this account mode once in the panel above.');
        message.textContent = 'No active backend broker connection exists for this mode. Connect it once in Settings; subsequent sessions reuse that connection without asking for the SSID.';
        button.disabled = false; button.textContent = `START ${mode.toUpperCase()} SESSION ↗`; return;
      }
      button.textContent = 'STARTING…';
      await api('/api/bot/start', { method: 'POST', body: payload });
      state.lastSettings = payload;
      state.preferences.martingaleMaxLevel = martingaleLevel;
      savePreferences();
      state.brokerVerified = true; state.verifiedMode = mode; // The backend broker connection remains alive after the session ends.
      state.eventCursor = 0; state.report = null; state.botStatus = 'starting';
      state.modalStep = 'session'; renderModal();
      updateHomeFromStatus({ status: 'starting', mode, trades: 0, wins: 0, losses: 0, pnl: 0, win_rate: 0 });
      startPolling(); playSound('success');
    } catch (error) {
      message.textContent = error.message;
      button.disabled = false;
      button.textContent = `START ${mode.toUpperCase()} SESSION ↗`;
      playSound('error');
    }
  }

  function renderSession() {
    const s = state.lastStatus || { status: state.botStatus, mode: state.accountMode, pnl: 0, trades: 0, wins: 0, losses: 0, win_rate: 0 };
    const mode = String(s.mode || state.accountMode).toUpperCase();
    setModalHeading('LIVE SESSION MONITOR', `Nexus ${mode.toLowerCase()} session`);
    updateSteps(2);
    $('modalContent').innerHTML = `
      <div class="session-banner"><strong><span class="pulse-dot"></span><span id="sessionStateText">${escapeHtml(String(s.status || 'starting').toUpperCase())}</span></strong><small>${mode} · ONE OPEN TRADE</small></div>
      <div class="session-metrics">
        <div class="session-metric"><span>SESSION P/L</span><strong id="sessionPnl">${formatMoney(s.pnl)}</strong></div>
        <div class="session-metric"><span>TRADES</span><strong id="sessionTrades">${s.trades || 0}</strong></div>
        <div class="session-metric"><span>WIN RATE</span><strong id="sessionWinRate">${Number(s.win_rate || 0).toFixed(1)}%</strong></div>
      </div>
      <div class="eyebrow" style="margin-bottom:9px">ACTIVITY FEED</div>
      <div class="log-window" id="logWindow"><div class="log-line"><span class="log-time">--:--:--</span><span class="log-msg">Waiting for engine events…</span></div></div>
      <p class="session-footnote">Stopping allows the current broker operation to settle before the engine exits. Keep the backend running while a trade is open.</p>
      <div class="modal-actions" id="sessionActions"><button type="button" class="secondary-button" id="sessionClose">MINIMIZE</button><button type="button" class="primary-button" id="stopButton">STOP SESSION</button></div>`;
    $('sessionClose').addEventListener('click', closeModal);
    $('stopButton').addEventListener('click', requestStop);
    state.eventCursor = 0; fetchEvents(); paintSessionStatus(s);
  }

  function formatMoney(value) {
    const n = Number(value || 0);
    return `${n > 0 ? '+' : ''}${n.toFixed(2)}`;
  }

  function formatAccountBalance(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '$0.00';
    return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function paintSessionStatus(s) {
    if (!$('sessionStateText')) return;
    $('sessionStateText').textContent = String(s.status || 'running').toUpperCase();
    $('sessionPnl').textContent = formatMoney(s.pnl);
    $('sessionPnl').style.color = Number(s.pnl || 0) >= 0 ? 'var(--green)' : 'var(--red)';
    $('sessionTrades').textContent = String(s.trades || 0);
    $('sessionWinRate').textContent = `${Number(s.win_rate || 0).toFixed(1)}%`;
    const stop = $('stopButton');
    if (stop) {
      stop.disabled = ['stopping', 'completed', 'error', 'stopped'].includes(s.status);
      stop.textContent = s.status === 'stopping' ? 'STOP REQUESTED…' : 'STOP SESSION';
    }
  }

  function appendEvents(entries) {
    const windowEl = $('logWindow');
    if (!windowEl || !entries?.length) return;
    const isPlaceholder = windowEl.querySelector('.log-line')?.textContent.includes('Waiting for engine events');
    if (isPlaceholder) windowEl.innerHTML = '';
    for (const entry of entries) {
      const line = document.createElement('div');
      line.className = `log-line ${['green', 'red', 'yellow'].includes(entry.style) ? entry.style : ''}`;
      const t = document.createElement('span'); t.className = 'log-time'; t.textContent = entry.time || '';
      const msg = document.createElement('span'); msg.className = 'log-msg'; msg.textContent = entry.message || '';
      line.append(t, msg); windowEl.appendChild(line);
      const eventText = String(entry.message || '').toLowerCase();
      if (eventText.includes('win 🟢')) playSound('success');
      else if (eventText.includes('loss 🔴')) playSound('warning');
      else if (eventText.includes('halted safely') || eventText.includes('error')) playSound('error');
    }
    windowEl.scrollTop = windowEl.scrollHeight;
  }

  async function fetchEvents() {
    try {
      const result = await api(`/api/bot/events?after=${state.eventCursor}`);
      appendEvents(result.events || []);
      state.eventCursor = Number(result.next ?? state.eventCursor);
    } catch (error) { /* Status polling surfaces auth/network problems. */ }
  }

  async function requestStop() {
    const button = $('stopButton');
    if (button) { button.disabled = true; button.textContent = 'REQUESTING…'; }
    try {
      await api('/api/bot/stop', { method: 'POST' });
      state.botStatus = 'stopping'; toast('Stop requested. Current trade will settle first.'); playSound('tap');
    } catch (error) {
      if (button) { button.disabled = false; button.textContent = 'STOP SESSION'; }
      toast(error.message); playSound('error');
    }
  }

  function startPolling() {
    stopPolling(); pollStatus();
    state.pollTimer = window.setInterval(pollStatus, 1100);
  }

  function stopPolling() {
    if (state.pollTimer) window.clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  async function pollStatus() {
    if (state.pollBusy || !state.token) return;
    state.pollBusy = true;
    try {
      const status = await api('/api/bot/status');
      state.lastStatus = status; state.botStatus = status.status;
      updateHomeFromStatus(status); await fetchEvents();
      if (state.modalStep === 'session') paintSessionStatus(status);
      if (['completed', 'error', 'stopped'].includes(status.status)) {
        stopPolling(); state.brokerVerified = false;
        try { state.report = await api('/api/bot/report'); } catch (error) { state.report = null; }
        if (state.report && state.modalStep === 'session') { state.modalStep = 'report'; renderModal(); }
        updateOrbForStatus(status.status); playSound(status.status === 'error' ? 'error' : 'success');
      }
    } catch (error) {
      if (error.message.includes('sign in') || error.message.includes('expired')) signOut(true);
    } finally { state.pollBusy = false; }
  }

  function updateModeChip(mode) {
    const chip = $('homeModeChip');
    if (!chip) return;
    const name = String(mode || 'demo').toUpperCase();
    chip.innerHTML = `<i></i> ${name} ENVIRONMENT`;
    chip.classList.toggle('live-mode-chip', name === 'LIVE');
  }

  function updateHomeFromStatus(status) {
    if (status.account_balance !== null && status.account_balance !== undefined && Number.isFinite(Number(status.account_balance))) {
      state.accountBalance = Number(status.account_balance);
    }
    $('homeBalance').textContent = state.accountBalance === null ? '$0.00' : formatAccountBalance(state.accountBalance);
    $('homePnl').textContent = status.pnl == null ? '—' : formatMoney(status.pnl);
    $('homeTrades').textContent = status.trades == null ? '—' : String(status.trades);
    $('homeWinRate').textContent = status.win_rate == null ? '—' : `${Number(status.win_rate).toFixed(1)}%`;
    $('homePnl').style.color = Number(status.pnl || 0) >= 0 ? 'var(--green)' : 'var(--red)';
    const running = ['starting', 'running', 'stopping'].includes(status.status);
    const mode = status.mode || state.accountMode;
    updateModeChip(mode);
    $('homeStatusText').textContent = running ? (status.status === 'stopping' ? 'STOP REQUESTED' : `${String(mode).toUpperCase()} SESSION ACTIVE`) : 'SYSTEM STANDBY';
    $('homeStatusDot').classList.toggle('live', running);
    updateOrbForStatus(status.status);
  }

  // The orb is intentionally label-free. Its visible contents are the balance only;
  // click/tap behavior remains on the button itself and is exposed via aria-label.
  function updateOrbForStatus(_status) { /* no copy is attached to the circular control */ }

  async function refreshHomeStatus() {
    try {
      const status = await api('/api/bot/status');
      state.lastStatus = status; state.botStatus = status.status;
      const sessionActive = ['starting', 'running', 'stopping'].includes(status.status);
      if (sessionActive && status.mode) state.accountMode = status.mode.toLowerCase();
      else if (!savedBrokerFor(state.preferences.accountMode) && status.mode && !savedBrokerFor(state.accountMode)) state.accountMode = status.mode.toLowerCase();
      else state.accountMode = state.preferences.accountMode || state.accountMode;
      updateHomeFromStatus(status);
      if (['starting', 'running', 'stopping'].includes(status.status)) {
        state.eventCursor = 0; startPolling();
      } else if (['completed', 'error', 'stopped'].includes(status.status)) {
        try { state.report = await api('/api/bot/report'); } catch (error) { state.report = null; }
        updateOrbForStatus(status.status);
      }
    } catch (error) { toast(error.message); }
  }

  async function beginNewSession() {
    state.report = null;
    state.botStatus = 'idle';
    try {
      await loadBrokerConnections();
    } catch (error) {
      toast(`Could not check broker connections: ${error.message}`);
      return;
    }

    const active = savedBrokerFor(state.accountMode);
    const otherMode = state.accountMode === 'demo' ? 'live' : 'demo';
    const other = savedBrokerFor(otherMode);
    if (!active && !other) {
      openModal('connect'); // SSID is requested only for the first broker link.
      return;
    }
    if (!active && other) {
      state.accountMode = otherMode;
      state.preferences.accountMode = otherMode;
      savePreferences();
    }
    // The authenticated broker client stays in the backend process between runs.
    // A New Session never reads phone storage and never opens the SSID page.
    state.brokerVerified = true;
    state.verifiedMode = state.accountMode;
    openModal('settings');
  }


  async function handleOrb() {
    playSound('tap');
    if (['starting', 'running', 'stopping'].includes(state.botStatus)) { openModal('session'); return; }
    if (state.report) { openModal('report'); return; }
    await beginNewSession();
  }

  function renderReport() {
    const r = state.report || {};
    const mode = String(r.mode || state.accountMode).toUpperCase();
    setModalHeading('SESSION COMPLETE', `${mode} session report`); updateSteps(3);
    const pnl = Number(r.pnl || 0); const duration = formatDuration(r.runtime_seconds || 0);
    $('modalContent').innerHTML = `
      <div class="report-top"><div><span>FINAL ${mode} P/L</span><strong style="color:${pnl >= 0 ? 'var(--green)' : 'var(--red)'}">${formatMoney(pnl)}</strong></div><div class="report-status">● ${escapeHtml(String(r.status || 'complete').toUpperCase())}</div></div>
      <div class="report-grid">
        <div class="report-cell"><span>Total trades</span><strong>${Number(r.trades || 0)}</strong></div>
        <div class="report-cell"><span>Wins / losses</span><strong>${Number(r.wins || 0)} / ${Number(r.losses || 0)}</strong></div>
        <div class="report-cell"><span>Win rate</span><strong>${Number(r.win_rate || 0).toFixed(1)}%</strong></div>
        <div class="report-cell"><span>Runtime</span><strong>${duration}</strong></div>
        <div class="report-cell"><span>Opening balance</span><strong>${r.starting_account_balance == null ? '—' : formatAccountBalance(r.starting_account_balance)}</strong></div>
        <div class="report-cell"><span>Closing balance</span><strong>${r.ending_account_balance == null ? '—' : formatAccountBalance(r.ending_account_balance)}</strong></div>
        <div class="report-cell"><span>Analysis timeframe</span><strong>${escapeHtml(r.timeframe || '—')}</strong></div>
        <div class="report-cell"><span>Trade expiry</span><strong>${escapeHtml(r.expiry || '—')}</strong></div>
        <div class="report-cell"><span>Take-profit / stop-loss</span><strong>${escapeHtml(r.take_profit ?? '—')} / ${escapeHtml(r.stop_loss ?? '—')}</strong></div>
        <div class="report-cell"><span>Martingale peak / limit</span><strong>${Number(r.max_martingale_level_seen || 0)} / ${Number(r.martingale_max_level ?? 0)}</strong></div>
        <div class="report-cell"><span>GNN checkpoint</span><strong>${escapeHtml(r.gnn_status || '—')}</strong></div>
        <div class="report-cell"><span>PPO policy</span><strong>${escapeHtml(r.ppo_status || '—')}</strong></div>
      </div>
      ${r.error ? `<div class="warning-note"><span>!</span><div>${escapeHtml(r.error)}</div></div>` : ''}
      <p class="report-note">${escapeHtml(r.martingale_note || '')} Results are historical and do not predict future outcomes.</p>
      <div class="modal-actions"><button type="button" class="secondary-button" id="exportReport">EXPORT REPORT</button><button type="button" class="primary-button" id="newSession">NEW SESSION ↗</button></div>`;
    $('exportReport').addEventListener('click', exportReport);
    $('newSession').addEventListener('click', beginNewSession);
  }

  function renderAccount() {
    setModalHeading('ACCOUNT CENTRE', 'Account details & preferences'); updateSteps(3);
    const user = state.user || {};
    const s = state.lastStatus || {};
    const savedDemo = Boolean(savedBrokerFor('demo'));
    const savedLive = Boolean(savedBrokerFor('live'));
    const details = [
      ['Email address', user.email || '—'], ['Account ID', user.id ?? '—'],
      ['Selected broker mode', String(state.accountMode || 'demo').toUpperCase()],
      ['Broker connection', state.brokerVerified ? `Verified ${state.verifiedMode?.toUpperCase()}` : 'Not currently verified'],
      ['DEMO broker connection', savedDemo ? 'Active in backend memory' : 'Not connected'],
      ['LIVE broker connection', savedLive ? 'Active in backend memory' : 'Not connected'],
      ['Account balance', state.accountBalance == null ? '—' : formatAccountBalance(state.accountBalance)],
      ['Bot status', String(s.status || state.botStatus || 'idle').toUpperCase()],
      ['Session trades', Number(s.trades || 0)], ['Wins', Number(s.wins || 0)],
      ['Losses', Number(s.losses || 0)], ['Win rate', `${Number(s.win_rate || 0).toFixed(1)}%`],
      ['Session P/L', formatMoney(s.pnl || 0)], ['App version', APP_VERSION],
    ];
    $('modalContent').innerHTML = `
      <div class="account-identity"><div class="account-avatar">${escapeHtml((user.email || 'N').slice(0,1).toUpperCase())}</div><div><strong>${escapeHtml(user.email || 'Nexus user')}</strong><small>NEXUS MASK MEMBER</small></div></div>
      <div class="account-grid">${details.map(([label, value]) => `<div class="account-cell"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join('')}</div>
      <div class="preference-panel"><div class="preference-heading">APP EXPERIENCE</div>
        <label class="preference-row"><span><strong>Sound effects</strong><small>Subtle tones for actions, wins and warnings</small></span><input id="soundPreference" type="checkbox" ${state.preferences.sound ? 'checked' : ''}></label>
        <label class="preference-row"><span><strong>Motion & animations</strong><small>Orbital rings, transitions and UI effects</small></span><input id="motionPreference" type="checkbox" ${state.preferences.motion ? 'checked' : ''}></label>
      </div>
      <p class="field-hint">Pocket Option credentials are not saved on the phone or disk. The backend keeps the authenticated WebSocket client in memory until you disconnect it or the backend process stops. New Session goes directly to Settings while the connection is active.</p>
      <div class="modal-actions"><button type="button" class="secondary-button" id="removeBrokerButton">DISCONNECT BROKER ACCOUNTS</button><button type="button" class="primary-button" id="accountLogoutButton">LOG OUT</button></div>`;
    $('soundPreference').addEventListener('change', (event) => { state.preferences.sound = event.target.checked; savePreferences(); if (state.preferences.sound) playSound('tap'); });
    $('motionPreference').addEventListener('change', (event) => { state.preferences.motion = event.target.checked; savePreferences(); });
    $('removeBrokerButton').addEventListener('click', async () => {
      const removed = await clearSavedBroker();
      if (!removed) return;
      state.accountMode = 'demo'; state.preferences.accountMode = 'demo'; savePreferences();
      toast('Broker connections disconnected. To reconnect, link an account in Settings.');
      renderAccount();
    });
    $('accountLogoutButton').addEventListener('click', () => signOut());
  }

  function formatDuration(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h ? `${h}h ${m}m` : (m ? `${m}m ${sec}s` : `${sec}s`);
  }

  function exportReport() {
    if (!state.report) return;
    const rows = Object.entries(state.report).filter(([key, value]) => typeof value !== 'object' && value !== null);
    const csv = ['Metric,Value', ...rows.map(([key, value]) => `"${String(key).replace(/"/g, '""')}","${String(value).replace(/"/g, '""')}"`)].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob); const a = document.createElement('a');
    a.href = url; a.download = `nexus-mask-report-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
    toast('Session report exported.');
  }

  let splashDismissed = false;
  function dismissBootSplash() {
    if (splashDismissed) return;
    splashDismissed = true;
    const splash = $('bootSplash');
    if (!splash) return;
    splash.classList.add('boot-splash-ready');
    window.setTimeout(() => splash.classList.add('hidden'), 340);
  }

  function hideBootSplash() {
    const minimumVisibleMs = 450;
    const delay = Math.max(0, minimumVisibleMs - (Date.now() - bootStartedAt));
    window.setTimeout(dismissBootSplash, delay);
  }

  // The opening animation can never hold the user for more than ~2.6 seconds.
  window.setTimeout(dismissBootSplash, 2250);

  async function bootstrap() {
    try {
      await initSecureStorage();
      await removeLegacyBrokerVaultEntries();
      loadPreferences();
      state.token = (await secureGet('auth_token')) || sessionStorage.getItem('nexus_token') || '';
      setAuthMode('login');
      if (state.token) await showApp(); else showAuth();
    } catch (error) {
      console.error('Nexus bootstrap failed', error);
      showAuth();
      toast('Startup encountered an issue. Please sign in again.');
    } finally {
      hideBootSplash();
    }
  }

  $('loginTab').addEventListener('click', () => setAuthMode('login'));
  $('signupTab').addEventListener('click', () => setAuthMode('signup'));
  $('authForm').addEventListener('submit', submitAuth);
  $('authPassword').addEventListener('input', () => updatePasswordStrength($('authPassword').value, $('authEmail').value));
  $('authEmail').addEventListener('input', () => updatePasswordStrength($('authPassword').value, $('authEmail').value));
  $('forgotPasswordButton').addEventListener('click', openForgotPassword);
  $('forgotBackButton').addEventListener('click', closeForgotPassword);
  $('forgotRequestForm').addEventListener('submit', requestPasswordOtp);
  $('forgotResetForm').addEventListener('submit', resetPassword);
  $('resendForgotOtp').addEventListener('click', resendPasswordOtp);
  $('forgotNewPassword').addEventListener('input', () => updatePasswordStrength($('forgotNewPassword').value, state.forgotEmail, 'resetPasswordStrengthBar', 'resetPasswordStrengthText'));
  $('mainOrb').addEventListener('click', handleOrb);
  $('accountButton').addEventListener('click', () => openModal('account'));
  $('modalClose').addEventListener('click', closeModal);
  $('modalBackdrop').addEventListener('click', (event) => { if (event.target === $('modalBackdrop')) closeModal(); });
  $('historyButton').addEventListener('click', async () => {
    if (!state.report) await refreshHomeStatus();
    if (state.report) openModal('report'); else toast('No completed report is available in this app session yet.');
  });

  if (window.cordova) document.addEventListener('deviceready', bootstrap, { once: true });
  else bootstrap();
})();
