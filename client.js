// dsh-plugin-ink-study client bundle (DSH 0.3.x, zero-build lazy CJS factory)
// Registers a left-sidebar navigation button ("素笺学习") and a full-area main panel
// hosting the bundled /study/ web app in a same-origin iframe (reusing DSH session auth).
window.__ModuleLoader__.load({
  id: 'dsh-plugin-ink-study',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const { useState, useMemo } = React;

    const PANEL_ID = 'ink-study';
    const name = 'ink-study';
    const inject = ['slots'];

    function InkStudyIcon(props) {
      const size = (props && props.size) || 18;
      return h(
        'svg',
        {
          xmlns: 'http://www.w3.org/2000/svg',
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M12 20h9' }),
        h('path', { d: 'M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z' }),
        h('path', { d: 'M4 6h5' }),
        h('path', { d: 'M4 10h3' }),
      );
    }

    function resolveStudyPrefix(config) {
      const raw = config && config.studyPrefix;
      let val = '';
      if (typeof raw === 'string') val = raw;
      else if (raw && typeof raw.get === 'function') {
        const g = raw.get();
        if (typeof g === 'string') val = g;
      } else if (raw && typeof raw.value === 'string') {
        val = raw.value;
      }
      const norm = val.trim().replace(/\/+$/, '');
      if (!norm || norm.includes('[object')) return '/study';
      return norm.startsWith('/') ? norm : '/' + norm;
    }

    function makeMainPanel(studyPrefix) {
      const pathWithSlash = resolveStudyPrefix({ studyPrefix }) + '/';

      return function InkStudyMainPanel() {
        const [reloadKey, setReloadKey] = useState(0);
        const studyUrl = useMemo(() => {
          try {
            return new URL(pathWithSlash, window.location.origin).toString();
          } catch {
            return pathWithSlash;
          }
        }, []);

        const iframeSrc = reloadKey === 0 ? studyUrl : studyUrl + (studyUrl.includes('?') ? '&' : '?') + '_r=' + reloadKey;

        return h(
          'div',
          {
            style: {
              display: 'flex',
              flexDirection: 'column',
              width: '100%',
              height: '100%',
              minWidth: 0,
              minHeight: 0,
              flex: '1 1 auto',
              background: '#ffffff',
              color: '#14171a',
            },
          },
          h(
            'div',
            {
              style: {
                height: '38px',
                flex: '0 0 38px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '0 14px',
                borderBottom: '1px solid rgba(20, 23, 26, 0.08)',
                background: 'var(--dsw-alias-bg-base, #fafbfc)',
                color: 'var(--dsw-alias-text-primary, #14171a)',
                fontSize: '13px',
                boxSizing: 'border-box',
              },
            },
            h(
              'div',
              { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', fontWeight: 600 } },
              h(InkStudyIcon, { size: 15 }),
              h('span', null, '素笺学习 · InkStudy'),
            ),
            h(
              'div',
              { style: { display: 'inline-flex', alignItems: 'center', gap: '8px' } },
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => setReloadKey((k) => k + 1),
                  style: {
                    height: '26px',
                    padding: '0 10px',
                    borderRadius: '6px',
                    border: '1px solid rgba(128, 128, 128, 0.25)',
                    background: 'transparent',
                    color: 'inherit',
                    fontSize: '12px',
                    cursor: 'pointer',
                  },
                },
                '刷新',
              ),
              h(
                'a',
                {
                  href: studyUrl,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  style: {
                    height: '26px',
                    lineHeight: '24px',
                    padding: '0 10px',
                    borderRadius: '6px',
                    border: '1px solid rgba(128, 128, 128, 0.25)',
                    background: 'transparent',
                    color: 'inherit',
                    fontSize: '12px',
                    textDecoration: 'none',
                    boxSizing: 'border-box',
                  },
                },
                '新窗口打开',
              ),
            ),
          ),
          h('iframe', {
            key: reloadKey,
            src: iframeSrc,
            title: '素笺学习 · InkStudy',
            allow: 'clipboard-read; clipboard-write; fullscreen',
            style: {
              flex: '1 1 auto',
              width: '100%',
              height: '100%',
              minHeight: 0,
              border: 0,
              display: 'block',
              background: '#ffffff',
            },
          }),
        );
      };
    }

    function apply(ctx, config) {
      const studyPrefix = resolveStudyPrefix(config);
      const MainPanel = makeMainPanel(studyPrefix);

      ctx.slots.inject('main', () =>
        ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
          },
          MainPanel,
        ),
      );

      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 15,
            label: () => '素笺学习',
          },
          InkStudyIcon,
        ),
      );
    }

    exports.PANEL_ID = PANEL_ID;
    exports.name = name;
    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
