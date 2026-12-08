/**
 * Client half of market-index-cache.
 *
 * The configuration section renders directly on the bundle's own detail page
 * (`plugins.bundle.config`, keyed by the package name) — the same pattern
 * open-in-zed uses — with no second click into a row page. It reads the current
 * values from the Host's GET route and saves through POST; the Host applies a
 * saved value to the live wrapper immediately, so no restart is needed for the
 * day count.
 */

window.__ModuleLoader__.load({
  // Must be the full npm package name: the client-modules loader matches the
  // registered id against the package name it loaded, so a short id makes it
  // report "loaded without registering".
  id: 'dsh-market-index-cache',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'market-index-cache'
    // Absolute: a relative URL would resolve against the page's directory and
    // miss the Host route (the same convention dsh-auto-memory uses).
    const CONFIG_ROUTE = '/api/market-index-cache/config'

    const dictionaries = {
      zh: {
        'config.section': '插件索引缓存',
        'config.days': '缓存天数',
        'config.timeout': '下载超时（秒）',
        'config.enabled': '启用缓存',
        'config.save': '保存',
        'config.saved': '已保存',
        'config.saveFailed': '保存失败',
        'config.error': '缓存不可用：',
        'config.hint': '本地索引在有效期内可直接使用，到期后会重新下载。设为 0 则不使用本地缓存。保存后立即生效。',
        'config.timeoutHint': '每次下载索引最多等待多少秒。如果索引文件较大或网络较慢，可以延长等待时间。',
        'config.invalid': '缓存天数需为 0–{max} 的整数',
        'config.invalidTimeout': '下载超时需为 1–{max} 的整数秒',
      },
      en: {
        'config.section': 'Plugin index cache',
        'config.days': 'Cache days',
        'config.timeout': 'Download timeout (s)',
        'config.enabled': 'Enable cache',
        'config.save': 'Save',
        'config.saved': 'Saved',
        'config.saveFailed': 'Could not save',
        'config.error': 'Cache unavailable: ',
        'config.hint': 'Use the local index until it expires, then download a fresh copy. Set to 0 to skip the local cache. Changes take effect when saved.',
        'config.timeoutHint': 'The maximum wait, in seconds, for each index download. Increase it if the index is large or your connection is slow.',
        'config.invalid': 'Cache days must be an integer from 0 to {max}',
        'config.invalidTimeout': 'Download timeout must be an integer from 1 to {max} seconds',
      },
    }

    /*
     * Colors must use the app's real design tokens (--dsw-alias-label-*,
     * --dsw-alias-bg-l*, --dsw-alias-border-l*, --dsw-alias-brand-primary).
     * The names this file used before (--dsw-alias-text-primary,
     * --dsw-alias-bg-secondary, --dsw-alias-border-secondary, …) do not exist
     * in the client bundle; a var() referencing an undefined name invalidates
     * its whole declaration, so the number input rendered transparent and
     * borderless — present and clickable but invisible. Each token carries a
     * literal fallback so the control stays visible even if a token moves.
     */
    const styles = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '4px 0' },
      head: { fontSize: '13px', fontWeight: 500, color: 'var(--dsw-alias-label-primary, #333)' },
      row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      label: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #666)' },
      input: {
        width: '72px',
        padding: '5px 8px',
        fontSize: '13px',
        fontFamily: 'inherit',
        color: 'var(--dsw-alias-label-primary, #333)',
        background: 'var(--dsw-alias-bg-l2, rgba(127,127,127,0.12))',
        border: '1px solid var(--dsw-alias-border-l2, #b0b0b0)',
        borderRadius: '6px',
      },
      primary: {
        flex: '0 0 auto',
        padding: '6px 12px',
        fontSize: '13px',
        fontFamily: 'inherit',
        cursor: 'pointer',
        color: 'var(--dsw-alias-label-on-color, #fff)',
        background: 'var(--dsw-alias-brand-primary, #4d6bfe)',
        border: 'none',
        borderRadius: '6px',
      },
      hint: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, #999)' },
      ok: { fontSize: '12px', color: 'var(--dsw-alias-state-success-primary, #2a9d5c)' },
      err: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary, #d03050)' },
      checkbox: { width: '14px', height: '14px', accentColor: 'var(--dsw-alias-brand-primary, #4d6bfe)', cursor: 'pointer' },
    }

    /** POST one settings row; the Host's diagnosis is surfaced, not hidden. */
    async function saveSettings(values) {
      try {
        const response = await fetch(CONFIG_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(values),
        })
        const payload = await response.json().catch(() => ({}))
        if (response.ok && payload?.ok === true) return { ok: true }
        return { ok: false, detail: payload?.reason ?? payload?.error ?? `HTTP ${String(response.status)}` }
      } catch (error) {
        return { ok: false, detail: String(error?.message ?? error) }
      }
    }

    /** The configuration section shown inline on the bundle's detail page. */
    function CacheConfigSection({ t }) {
      // Seeded with the defaults so the spin boxes always have a current value
      // to step from. An empty number input makes the browser's arrows jump to
      // the `min` (1 for the timeout), which reads as "starts from 1".
      const [days, setDays] = React.useState('3')
      const [timeout, setTimeout] = React.useState('600')
      const [enabled, setEnabled] = React.useState(true)
      // Reported by the Host when it could not place the cache directory (no
      // profile, a relative path): without it the fields stay disabled and the
      // user sees an empty form with nothing to act on.
      const [hostError, setHostError] = React.useState('')
      // The ceiling comes from the Host rather than a constant here: two copies
      // of the same bound drift apart, and the one the user can see would be
      // the wrong one.
      const [maxDays, setMaxDays] = React.useState(365)
      const [maxTimeout, setMaxTimeout] = React.useState(86400)
      const [saving, setSaving] = React.useState(false)
      const [status, setStatus] = React.useState({ kind: 'idle', text: '' })

      React.useEffect(() => {
        let live = true
        void (async () => {
          try {
            const response = await fetch(CONFIG_ROUTE, { headers: { accept: 'application/json' } })
            if (!response.ok) return
            const payload = await response.json()
            if (!live) return
            if (Number.isFinite(payload?.maxAgeDays)) setDays(String(payload.maxAgeDays))
            if (Number.isFinite(payload?.maxDays)) setMaxDays(payload.maxDays)
            if (Number.isFinite(payload?.fetchTimeoutSec)) setTimeout(String(payload.fetchTimeoutSec))
            if (Number.isFinite(payload?.maxFetchTimeoutSec)) setMaxTimeout(payload.maxFetchTimeoutSec)
            if (typeof payload?.enabled === 'boolean') setEnabled(payload.enabled)
            setHostError(typeof payload?.error === 'string' ? payload.error : '')
          } catch {
            // Leave the field empty but editable; saving still works from typed values.
          }
        })()
        return () => { live = false }
      }, [])

      const parsed = Number(days)
      const valid = days !== '' && Number.isInteger(parsed) && parsed >= 0 && parsed <= maxDays
      const parsedTimeout = Number(timeout)
      const validTimeout = timeout !== '' && Number.isInteger(parsedTimeout) && parsedTimeout >= 1 && parsedTimeout <= maxTimeout

      const save = async () => {
        if (!valid) {
          setStatus({ kind: 'err', text: t('config.invalid').replace('{max}', String(maxDays)) })
          return
        }
        if (!validTimeout) {
          setStatus({ kind: 'err', text: t('config.invalidTimeout').replace('{max}', String(maxTimeout)) })
          return
        }
        // A second click would queue a second write of the same row.
        if (saving) return
        setSaving(true)
        try {
          const result = await saveSettings({ enabled, maxAgeDays: parsed, fetchTimeoutSec: parsedTimeout })
          if (result.ok) setStatus({ kind: 'ok', text: t('config.saved') })
          else setStatus({ kind: 'err', text: `${t('config.saveFailed')} (${result.detail})` })
        } finally {
          setSaving(false)
        }
      }

      return h('div', { style: styles.wrap }, [
        h('div', { key: 'head', style: styles.head }, t('config.section')),
        h('label', { key: 'enabledRow', style: styles.row }, [
          h('input', {
            key: 'box',
            type: 'checkbox',
            style: styles.checkbox,
            checked: enabled,
            onChange: event => { setEnabled(event.target.checked); setStatus({ kind: 'idle', text: '' }) },
          }),
          h('span', { key: 'text', style: styles.label }, t('config.enabled')),
        ]),
        h('div', { key: 'daysRow', style: styles.row }, [
          h('span', { key: 'label', style: styles.label }, t('config.days')),
          h('input', {
            key: 'days',
            type: 'number',
            min: 0,
            max: maxDays,
            step: 1,
            style: styles.input,
            value: days,
            placeholder: '3',
            onChange: event => { setDays(event.target.value); setStatus({ kind: 'idle', text: '' }) },
          }),
        ]),
        h('div', { key: 'daysHint', style: styles.hint }, t('config.hint')),
        h('div', { key: 'timeoutRow', style: styles.row }, [
          h('span', { key: 'label', style: styles.label }, t('config.timeout')),
          h('input', {
            key: 'timeout',
            type: 'number',
            min: 1,
            max: maxTimeout,
            step: 10,
            style: styles.input,
            value: timeout,
            placeholder: '600',
            onChange: event => { setTimeout(event.target.value); setStatus({ kind: 'idle', text: '' }) },
          }),
        ]),
        h('div', { key: 'timeoutHint', style: styles.hint }, t('config.timeoutHint')),
        h('div', { key: 'saveRow', style: styles.row }, [
          h('button', {
            key: 'save',
            type: 'button',
            style: styles.primary,
            onClick: save,
            disabled: !valid || !validTimeout || saving,
          }, t('config.save')),
        ]),
        hostError === ''
          ? null
          : h('div', { key: 'hostError', role: 'status', style: styles.err }, `${t('config.error')}${hostError}`),
        status.kind === 'idle'
          ? null
          : h('div', { key: 'status', role: 'status', style: status.kind === 'ok' ? styles.ok : styles.err }, status.text),
      ])
    }

    /** The slot entry: `page` renders the section; `summary` renders nothing. */
    function CacheConfigEntry({ view, t }) {
      if (view !== 'page') return null
      return h(CacheConfigSection, { t })
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'market-index-cache: dictionaries')
        // Bundle-level configuration renders inline on the bundle's detail page,
        // keyed by the package name — no extra click into a row page.
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          // The bundle page matches slot entries against the bundle's npm
          // package name (renderSlot(…, { entryKey: pkg.name })), so the key
          // must be the exact package name, not the short plugin name.
          key: 'dsh-market-index-cache',
          locale: NS,
        }, CacheConfigEntry))
      },
    }
  },
})
