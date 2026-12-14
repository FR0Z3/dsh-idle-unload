// One browser-loader artifact. No build step, Host patches or session ownership.
window.__ModuleLoader__.load({
  id: 'dsh-idle-unload',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const ID = 'dsh-idle-unload';
    const PANEL = `${ID}:sleep`;
    const TICK = 15_000;
    const GRACE = 5_000;
    const RELOAD_MARK = `${ID}:reloaded`;
    const ACTIVITY = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'focus', 'touchstart', 'beforeinput', 'drop'];

    function read(key, fallback) {
      try { return window.localStorage.getItem(`${ID}:${key}`) ?? fallback; }
      catch { return fallback; }
    }
    function minutes() {
      const value = Number(read('minutes', 15));
      return Number.isFinite(value) && value > 0 ? value : 15;
    }
    function mode() {
      try {
        if (window.localStorage.getItem(`${ID}:enabled`) === '0') return 'off';
        return window.localStorage.getItem(`${ID}:mode`) === 'reload' ? 'reload' : 'sleep';
      } catch { return 'off'; }
    }
    function events() {
      try {
        const list = JSON.parse(read('events', '[]'));
        return Array.isArray(list) ? list.slice(-50) : [];
      } catch { return []; }
    }
    function record(kind, detail = {}) {
      try {
        const next = [...events().slice(-49), { at: new Date().toISOString(), kind, ...detail }];
        window.localStorage.setItem(`${ID}:events`, JSON.stringify(next));
      } catch { /* Diagnostics are optional. */ }
    }

    // The dock proves that the ordinary composer is mounted. Borrow only its existing
    // binding and live stores, never retain a Session or keep an InputState snapshot.
    function sources(ctx, id) {
      const binding = ctx.sessions.binding(id);
      if (!binding) return null;
      const conversation = binding.ctx.get('conversation');
      return {
        id, session: binding.session, input: conversation.input.for(binding.ctx).state,
        inbox: binding.session.projections.faceOf('inbox'),
      };
    }

    function blocked(ctx, current, action) {
      if (!current) return 'no composer';
      if (!ctx.connection.generation.getSnapshot()) return 'offline';
      const { id, session, input, inbox } = current;
      const list = ctx.sessions.list.getSnapshot();
      const statuses = ctx.uiSession.sessionStatus.getSnapshot();
      if (list.phase !== 'ready' || !list.ids.includes(id)) return 'list not ready';
      if (ctx.sessions.binding(id)?.session !== session || list.byId[id]?.retainedBy.mainView !== 1) return 'switching';
      for (const status of statuses.values()) {
        if (status.pendingInteraction != null) return 'pending interaction';
        if (status.running) return 'running';
      }
      // Only catalog ids have Host baselines. A fallback subagent in byId can
      // legitimately have no status, but an explicit busy signal still vetoes.
      for (const key of list.ids) {
        const row = list.byId[key];
        if (row?.running !== false || statuses.get(key)?.running !== false) return 'busy or unknown';
      }
      for (const row of Object.values(list.byId)) {
        if (row.running === true) return 'running';
        if (row.id !== id && row.retainedBy.mainView) return 'switching';
        // A second retained editor could own browser-only files. Never materialize it to check.
        if (action === 'reload' && row.id !== id && Object.keys(row.retainedBy).length) return 'another binding';
        const queue = list.projectionsBySession[row.id]?.values.inbox;
        if (queue?.['next-turn']?.length || queue?.['next-step']?.length) return 'queued';
      }
      const s = session.getSnapshot();
      if (s.sessionId !== id || s.removed !== false || s.openState !== 'open' ||
          s.historyLoadStatus !== 'idle' || s.loadingOlder !== false || s.promptError) return 'session not ready';
      if (s.running !== false || s.awaitingFirstTurn !== false || s.pendingSubmissions?.length !== 0) return 'submitting';
      const editor = input.getSnapshot();
      if (editor.phase !== 'plain') return 'input busy';
      if (editor.attachmentIds?.length !== 0) return 'draft has attachments';
      const pending = inbox.getSnapshot();
      if (editor.queue?.length !== 0 || pending?.['next-turn']?.length !== 0 || pending?.['next-step']?.length !== 0) return 'queued or unknown';
      if (document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"], [data-question-key]')) return 'blocking ui';
      return null;
    }

    function install(ctx) {
      const { layout } = ctx;
      const panel = () => layout.panelInfo.getSnapshot().activePanelId;
      const hidden = () => document.visibilityState === 'hidden';
      let disposed = false;
      const docks = new Set();
      let current = null;
      let sleptThisInterval = false;
      let lastActivity = Date.now();
      let lastVerdict = '';
      let attempt = null;
      let sleeping = false;
      let wakeAt = null;
      let previewId = null;
      let settingsVersion = 0;
      const listeners = new Set();
      const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
      const status = () => Object.freeze({ version: 1, mode: mode(), previewOpen: previewId !== null,
        phase: disposed ? 'disposed' : sleeping ? 'sleeping' : attempt ? 'armed' : 'awake' });
      function publish() {
        for (const listener of listeners) listener();
        window.dispatchEvent(new CustomEvent(`${ID}:change`, { detail: status() }));
      }
      const idleMs = () => Math.max(0, Date.now() - lastActivity);
      function eligibility() {
        try {
          if (disposed || mode() === 'off') return 'disabled';
          if (!hidden()) return 'visible';
          if (sleeping) return 'sleeping';
          if (previewId !== null) return 'preview';
          if (panel() !== null) return 'other panel';
          if (idleMs() < minutes() * 60_000) return 'active';
          if (mode() === 'reload') {
            if (sleptThisInterval) return 'slept this interval';
            if (window.sessionStorage.getItem(RELOAD_MARK)) return 'already reloaded';
          }
          return blocked(ctx, current, mode()) ?? 'ready';
        } catch { return 'state unavailable'; }
      }
      function release() {
        const previous = attempt;
        attempt = null;
        if (!previous) return;
        window.clearTimeout(previous.timer);
        for (const off of previous.off) off();
      }
      function cancel(reason) {
        if (!attempt || sleeping) return;
        release();
        record('cancelled', { reason });
        publish();
      }
      function wake(reason) {
        if (!sleeping) return;
        const started = Date.now();
        const elapsed = started - attempt.since;
        const ownsPanel = panel() === PANEL;
        const id = attempt.target.id;
        sleeping = false;
        release();
        lastActivity = started;
        wakeAt = ownsPanel && !disposed ? { started, id } : null;
        record('wake', { reason, sleptMs: elapsed });
        if (ownsPanel) {
          try { layout.selectPanel(null); }
          catch { record('blocked', { reason: 'restore failed' }); }
        }
        publish();
      }
      function touch() {
        lastActivity = Date.now();
        if (sleeping) wake('activity');
        else cancel('activity');
      }
      function visibility() {
        if (!hidden()) {
          sleptThisInterval = false;
          try { window.sessionStorage.removeItem(RELOAD_MARK); } catch { /* reload stays guarded */ }
        }
        touch(); // A long visible idle interval never counts towards hidden time.
      }
      function preferencesChanged() {
        settingsVersion++;
        touch();
        publish();
      }
      function storage(event) {
        if (event.key === null || ['enabled', 'minutes', 'mode'].some(key => event.key === `${ID}:${key}`)) preferencesChanged();
      }
      function changed() {
        if (!attempt || disposed) return;
        let reason;
        try {
          if (sleeping && panel() !== PANEL) reason = 'navigated';
          else if (!hidden() || mode() !== attempt.action || minutes() !== attempt.minutes) reason = 'settings or visibility';
          else if (attempt.target.input.getSnapshot().draftRev !== attempt.draftRev) reason = 'draft changed';
          else if (sleeping) reason = blocked(ctx, attempt.target, 'sleep');
          else if (current !== attempt.target) reason = 'switching';
          else {
            const verdict = eligibility();
            if (verdict !== 'ready') reason = verdict;
          }
        } catch { reason = 'state unavailable'; }
        if (reason) {
          if (!sleeping) return cancel(reason);
          // replaceMain publishes an intermediate second mainView before it has
          // checked its navigation signal. Calling selectPanel inside that update
          // aborts the host's own navigation. Let the publisher finish first.
          const plan = attempt;
          if (plan.waking) return;
          plan.waking = true;
          queueMicrotask(() => { if (attempt === plan && sleeping) wake(reason); });
        }
      }
      function commit(plan) {
        if (attempt !== plan || disposed) return;
        changed(); // Final synchronous read, including attachments and every session's status.
        if (attempt !== plan) return;
        if (plan.action === 'reload') {
          try {
            window.sessionStorage.setItem(RELOAD_MARK, '1');
            if (window.sessionStorage.getItem(RELOAD_MARK) !== '1') return cancel('marker unavailable');
          } catch { return cancel('marker unavailable'); }
          release();
          record('reload', { idleMs: idleMs() });
          // Even a rejected navigation consumes the attempt: no hidden retry loop.
          try { window.location.reload(); } catch { record('blocked', { reason: 'reload failed' }); }
          publish();
          return;
        }
        // selectPanel may publish synchronously; the dock unmount is expected now.
        sleeping = true;
        plan.since = Date.now();
        try {
          layout.selectPanel(PANEL);
          if (panel() !== PANEL) return wake('panel unavailable');
          sleptThisInterval = true;
          record('sleep', { idleMs: idleMs() });
          publish();
        } catch { wake('panel unavailable'); }
      }
      function tick() {
        if (disposed) return;
        if (attempt) return changed();
        const verdict = eligibility();
        if (verdict !== lastVerdict) {
          lastVerdict = verdict;
          if (!['ready', 'visible', 'active'].includes(verdict)) record('blocked', { reason: verdict });
        }
        if (verdict !== 'ready') return;
        const plan = { target: current, action: mode(), minutes: minutes(), off: [] };
        attempt = plan;
        try {
          for (const store of [ctx.connection.generation, layout.panelInfo, ctx.uiSession.sessionStatus,
              ctx.sessions.list, current.session, current.input, current.inbox]) {
            plan.off.push(store.subscribe(changed));
          }
          // Track a programmatic edit without retaining any draft content.
          plan.draftRev = current.input.getSnapshot().draftRev;
          plan.timer = window.setTimeout(() => commit(plan), GRACE);
          record('armed', { mode: plan.action });
          publish();
        } catch { cancel('subscription unavailable'); }
      }
      function dock(id) {
        if (disposed) return;
        // A second embedded composer must not overwrite the main editor's guard.
        const mounted = { id };
        docks.add(mounted);
        function reconcile() {
          current = null;
          if (disposed || docks.size !== 1) return;
          try { current = sources(ctx, docks.values().next().value.id); } catch { /* fail closed */ }
        }
        reconcile();
        if (wakeAt !== null && current) {
          if (id === wakeAt.id) record('composer ready', { delayMs: Date.now() - wakeAt.started });
          wakeAt = null;
        }
        if (!sleeping) touch();
        return () => {
          docks.delete(mounted);
          reconcile();
          if (!sleeping) cancel('composer unmounted');
        };
      }
      // Normally visibilitychange restores the view before paint. Also offer a
      // way back if a layout recreation left our key active without its plan.
      function resume() {
        if (sleeping) wake('manual');
        else if (!disposed && panel() === PANEL) layout.selectPanel(null);
      }
      function preview(id) {
        if (disposed) return;
        touch();
        previewId = id;
        publish();
      }
      function start() {
        for (const type of ACTIVITY) window.addEventListener(type, touch, { capture: true, passive: true });
        document.addEventListener('visibilitychange', visibility);
        window.addEventListener('storage', storage);
        visibility();
        let observer;
        try {
          observer = new window.PerformanceObserver(list => {
            for (const task of list.getEntries()) {
              if (task.duration >= 200) record('longtask', { duration: Math.round(task.duration) });
            }
          });
          observer.observe({ entryTypes: ['longtask'] });
        } catch { observer?.disconnect(); }
        let expected = Date.now() + TICK;
        const timer = window.setInterval(() => {
          const lateMs = Date.now() - expected;
          expected = Date.now() + TICK;
          if (lateMs > 2000) record('gap', { lateMs, hidden: hidden() });
          tick();
        }, TICK);
        const api = Object.freeze({ status, minutes, idleMs, events, checkNow: () => eligibility(),
          draftImages: () => current?.input.getSnapshot().attachmentIds.length ?? null });
        window.dshIdleUnload = api;
        record('installed', { mode: mode(), minutes: minutes() });
        publish();
        return () => {
          disposed = true;
          window.clearInterval(timer);
          observer?.disconnect();
          for (const type of ACTIVITY) window.removeEventListener(type, touch, true);
          document.removeEventListener('visibilitychange', visibility);
          window.removeEventListener('storage', storage);
          docks.clear();
          previewId = current = null;
          if (sleeping) wake('disposed');
          else { release(); publish(); }
          listeners.clear();
          if (window.dshIdleUnload === api) delete window.dshIdleUnload;
        };
      }
      return { start, dock, subscribe, resume, preview, getPreview: () => previewId,
        preferencesChanged, getSettings: () => settingsVersion };
    }

    // A cold preview is request-local. Unlike refreshProjections, this one-shot read
    // does not enlist every previewed row in the Client's reconnect refresh set.
    async function readPreview(ctx, id, signal) {
      const list = ctx.sessions.list.getSnapshot();
      const row = list.byId[id];
      if (!row || list.phase !== 'ready') return { state: 'unavailable' };
      if (row.formatStatus === 'migration-required') return { state: 'migration' };
      let outline = list.projectionsBySession[id]?.values.turnOutline;
      if (!Array.isArray(outline)) {
        const result = await ctx.remote.session.projections({ sessionId: id }, signal);
        if (!result.ok) return { state: 'failed' };
        if (result.value?.kind === 'migration-required') return { state: 'migration' };
        if (result.value?.kind !== 'sequenced') return { state: 'unavailable' };
        outline = result.value.values.turnOutline;
      }
      if (!Array.isArray(outline)) return { state: 'unavailable' };
      const turns = outline.slice(-3).filter(item => Number.isInteger(item?.turn) &&
        typeof item.prompt === 'string' && typeof item.response === 'string')
        .map(({ turn, prompt, response }) => ({ turn, prompt, response }));
      return turns.length ? { state: 'ready', turns } : { state: 'empty' };
    }

    function requestPreview(ctx, id, receive) {
      const controller = new AbortController();
      const { signal } = controller;
      const timer = window.setTimeout(() => {
        controller.abort();
        receive({ state: 'failed' });
      }, 15_000);
      readPreview(ctx, id, signal).catch(() => ({ state: 'failed' })).then(value => {
        window.clearTimeout(timer);
        if (!signal.aborted) receive(value);
      });
      return () => { window.clearTimeout(timer); controller.abort(); };
    }

    const texts = {
      zh: {
        sleep: '轻休眠', reload: '安全重载', off: '关闭', title: '后台闲置', minutes: '分钟',
        sleepHint: '隐藏且空闲后暂时卸下聊天视图，返回时自动恢复。右键会话可快速预览。',
        reloadHint: '隐藏且空闲后整页刷新一次，会丢失滚动位置和临时界面状态。',
        offHint: '不自动休眠或刷新。仍可右键会话快速预览。', saveError: '无法保存本地设置。',
        asleep: '聊天视图已休眠', resume: '返回聊天', preview: '快速预览', recent: '最近 3 轮 · 只读摘要',
        close: '关闭', open: '打开会话', retry: '重试', loading: '正在读取摘要…', empty: '还没有对话轮次。',
        unavailable: '没有可用的摘要，或会话已不可用。', failed: '未能读取摘要，请重试。',
        migration: '该会话需要迁移。预览不会启动迁移。', openError: '无法打开会话，请稍后再试。',
        noPrompt: '无提问摘要', noResponse: '暂无回复摘要', turn: '轮次', denied: '当前没有预览权限。',
      },
      en: {
        sleep: 'Light sleep', reload: 'Guarded reload', off: 'Off', title: 'Background idle', minutes: 'Minutes',
        sleepHint: 'Temporarily unload the hidden chat view and restore it on return. Right-click a session for a quick preview.',
        reloadHint: 'Reload once while hidden and idle. Scroll position and temporary UI state will be lost.',
        offHint: 'No automatic sleep or reload. Quick preview is still available.', saveError: 'Could not save local preferences.',
        asleep: 'Chat view asleep', resume: 'Return to chat', preview: 'Quick preview', recent: 'Last 3 turns · Read-only excerpts',
        close: 'Close', open: 'Open session', retry: 'Retry', loading: 'Reading excerpts…', empty: 'No turns yet.',
        unavailable: 'No outline available, or the session is no longer available.', failed: 'Could not load the preview. Try again.',
        migration: 'Migration required. Preview will not start a migration.', openError: 'Could not open the session. Try again later.',
        noPrompt: 'No prompt excerpt', noResponse: 'No response excerpt yet', turn: 'Turn', denied: 'Preview access is not available.',
      },
    };
    const styles = `
      .diu-control,.diu-menu{font:inherit;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);cursor:pointer;border:0;border-radius:8px;padding:6px 12px;background:var(--dsw-alias-bg-layer-2)}
      .diu-menu{display:flex;gap:10px;align-items:center;background:none;width:100%;text-align:start;padding:6px 10px}
      .diu-control:hover,.diu-menu:hover,.diu-menu:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}
      .diu-control:focus-visible,.diu-menu:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
      .diu-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:14px;line-height:22px}
      .diu-setting{padding:16px 0;gap:8px;border-bottom:.5px solid var(--dsw-alias-border-l2)}
      .diu-setting .diu-text{padding-inline-end:clamp(8px,4vw,48px)}.diu-setting .diu-hint{margin-top:4px}
      .diu-setting .diu-control{box-sizing:border-box;height:36px;padding:0 14px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform)}
      .diu-setting input.diu-control{width:6em;cursor:text;appearance:textfield;padding:0 8px}
      .diu-setting select.diu-control{padding-inline-end:6px;max-width:100%}
      .diu-dialog h2{font:inherit;font-weight:600;margin:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
      .diu-close:not(:hover){background:none;color:var(--dsw-alias-label-secondary)}
      .diu-open{font-weight:600;color:var(--dsw-alias-link);border:1px solid var(--dsw-alias-border-l2)}
      .diu-text{flex:1 1 180px;min-width:0;overflow-wrap:anywhere}.diu-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
      .diu-dialog{pointer-events:auto;width:min(520px,92vw);max-height:85vh;margin:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:16px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-overlay);padding:0;overflow:auto}
      .diu-dialog::backdrop{background:color-mix(in srgb,var(--dsw-alias-label-primary) 18%,transparent)}
      .diu-content{display:flex;flex-direction:column;gap:16px;padding:20px;max-height:80vh;box-sizing:border-box}
      .diu-body{overflow:auto;overscroll-behavior:contain;font-size:14px;line-height:1.55;overflow-wrap:anywhere;user-select:text;white-space:pre-wrap}
      .diu-turn+.diu-turn{border-top:1px solid var(--dsw-alias-border-l1);margin-top:12px;padding-top:12px}
      .diu-turn strong{display:block;margin:4px 0}.diu-error{font-size:13px;color:var(--dsw-alias-state-error-primary)}
      .diu-sleep{margin:auto;align-self:center;text-align:center;color:var(--dsw-alias-label-secondary);padding:24px}
    `;

    function register(ctx, runtime) {
      function slot(name, options, component) {
        ctx.slots.inject(name, () => ctx.slots.register({ name, locale: ID, ...options }, component));
      }
      slot('conversation.composer.dock', { id: ID }, function Dock({ sessionId }) {
        React.useLayoutEffect(() => runtime.dock(sessionId), [sessionId]);
        return null;
      });
      slot('main', { key: PANEL }, function Sleep({ t }) {
        return h('section', { className: 'diu-sleep' }, h('p', null, t('asleep')),
          h('button', { className: 'diu-control', type: 'button', onClick: runtime.resume }, t('resume')));
      });
      slot('settings.general.item', { id: ID, order: 31 }, function Preferences({ t }) {
        const version = React.useSyncExternalStore(runtime.subscribe, runtime.getSettings);
        const [error, setError] = React.useState(false);
        const selected = mode();
        function save(key, value) {
          try {
            window.localStorage.setItem(`${ID}:${key}`, value);
            if (key === 'mode') window.localStorage.setItem(`${ID}:enabled`, value === 'off' ? '0' : '1');
            setError(false);
          } catch { setError(true); }
          runtime.preferencesChanged();
        }
        return h('div', { className: 'diu-row diu-setting' },
          h('div', { className: 'diu-text' }, h('label', { htmlFor: ID }, t('title')),
            h('div', { className: 'diu-hint' }, t(`${selected}Hint`)),
            error && h('div', { role: 'alert', className: 'diu-error' }, t('saveError'))),
          selected !== 'off' && h('label', { className: 'diu-row diu-hint' },
            h('input', { type: 'number', className: 'diu-control',
              key: version, defaultValue: minutes(), min: 0.1, step: 'any', 'aria-label': t('minutes'),
              onKeyDown: e => { if (e.key === 'Enter') e.currentTarget.blur(); },
              onBlur: e => {
                const n = e.currentTarget.valueAsNumber;
                if (!Number.isFinite(n) || n < 0.1) e.currentTarget.value = String(minutes());
                else if (n !== minutes()) save('minutes', String(n));
              } }), t('minutes')),
          h('select', { id: ID, className: 'diu-control', value: selected, onChange: e => save('mode', e.target.value) },
            ...['sleep', 'reload', 'off'].map(value => h('option', { key: value, value }, t(value)))));
      });
      slot('sidebar.workspaces.session.menu.item', { id: `${ID}:preview`, order: 100 }, function Menu(props) {
        const { sessionId, t } = props;
        const [, setOpen] = props.useMenuOpenState();
        if (!props.useSessionAccess(sessionId, 'session/projections')) return null;
        return h('button', { type: 'button', role: 'menuitem', className: 'diu-menu', 'aria-haspopup': 'dialog',
          onClick: () => { setOpen(false); runtime.preview(sessionId); } },
          h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 },
            h('path', { d: 'M1 8Q8-2 15 8Q8 18 1 8Z' }), h('circle', { cx: 8, cy: 8, r: 2 })), t('preview'));
      });
      function Preview({ id, t, useSessions, useSessionAccess }) {
        const dialog = React.useRef(null);
        const [result, setResult] = React.useState({ state: 'loading' });
        const [retry, setRetry] = React.useState(0);
        const [openError, setOpenError] = React.useState(false);
        const title = useSessions(s => s.phase === 'ready' ? s.byId[id]?.displayTitle : undefined);
        const allowed = useSessionAccess(id, 'session/projections');
        const canOpen = useSessionAccess(id, 'session/follow');
        const available = title !== undefined;
        const close = () => runtime.preview(null);
        React.useLayoutEffect(() => {
          const node = dialog.current;
          node.showModal();
          return () => node.close();
        }, []);
        React.useEffect(() => {
          if (!allowed || !available) return;
          setResult({ state: 'loading' });
          setOpenError(false);
          return requestPreview(ctx, id, value => {
            if (runtime.getPreview() === id) setResult(value);
          });
        }, [id, retry, allowed, available]);
        const state = !allowed ? 'denied' : !available ? 'unavailable' : result.state;
        function open() {
          try { ctx.uiWorkspace.openSession(id); close(); } catch { setOpenError(true); }
        }
        const button = (text, onClick) => h('button', { type: 'button', className: `diu-control diu-${text}`, onClick }, t(text));
        return h('dialog', { ref: dialog, className: 'diu-dialog', 'aria-labelledby': `${ID}-heading`,
          onCancel: e => { e.preventDefault(); close(); }, onClick: e => { if (e.target === e.currentTarget) close(); } },
          h('section', { className: 'diu-content' },
            h('header', { className: 'diu-row' }, h('div', { className: 'diu-text' },
              h('h2', { id: `${ID}-heading` }, (allowed && title) || t('preview')),
              h('div', { className: 'diu-hint' }, t('recent'))), button('close', close)),
            h('div', { className: 'diu-body', tabIndex: 0 }, state !== 'ready' ? h('div', { role: 'status' }, t(state)) :
              result.turns.map(item => h('article', { className: 'diu-turn', key: item.turn },
                h('div', { className: 'diu-hint' }, `${t('turn')} ${item.turn}`),
                h('strong', null, item.prompt || t('noPrompt')), item.response || t('noResponse')))),
            openError && h('div', { role: 'alert', className: 'diu-error' }, t('openError')),
            h('footer', { className: 'diu-row', style: { justifyContent: 'flex-end' } },
              state === 'failed' && button('retry', () => setRetry(n => n + 1)),
              available && canOpen && button('open', open))));
      }
      slot('shell.overlay', { id: ID }, function Overlay(props) {
        const id = React.useSyncExternalStore(runtime.subscribe, runtime.getPreview);
        return h(React.Fragment, null, h('style', null, styles), id && h(Preview, { ...props, id, key: id }));
      });
    }

    return {
      inject: ['slots', 'layout', 'locale', 'sessions', 'uiSession', 'uiWorkspace', 'conversation', 'connection', 'remote', 'remote.session'],
      apply(ctx) {
        if (window.dshIdleUnload) return;
        const runtime = install(ctx);
        ctx.effect(() => ctx.locale.register(ID, texts), `${ID}: translations`);
        register(ctx, runtime);
        ctx.effect(runtime.start, `${ID}: idle controller`);
      },
    };
  },
});
