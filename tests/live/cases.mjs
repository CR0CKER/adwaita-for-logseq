/**
 * The live cases: computed styles in a running Logseq.
 *
 * These exist because six of the seven bugs this suite locks down were cascade
 * bugs — the rule was present in the stylesheet and lost to a more specific one.
 * Reading the file proves a rule exists; only this tier proves it wins.
 *
 * Each case declares:
 *   needs: ['graph']  — skipped where the target cannot open one
 *   only: ['og']      — skipped on other targets, with the reason printed
 */
import assert from 'node:assert/strict';
import { parseRgb, parseColor, contrastRatio, over, toHex } from '../lib/color.mjs';
import { waitFor } from '../lib/cdp.mjs';
import { STARTUP_SETTINGS } from '../lib/scratch.mjs';
import { TEXT_COLOURS } from '../../src/settings-css.ts';

const ADWAITA = {
  dark: { view: 'rgb(29, 29, 32)', sidebar: 'rgb(46, 46, 50)', gray03: '#2e2e32' },
  light: { view: 'rgb(255, 255, 255)', sidebar: 'rgb(235, 235, 237)', gray03: '#f3f3f5' },
};

/** Read computed styles for several selectors in one round trip. */
const probe = (cdp, spec) =>
  cdp.evaluateJson(`(() => {
    const out = {};
    const spec = ${JSON.stringify(spec)};
    for (const [key, [selector, prop]] of Object.entries(spec)) {
      const el = selector === ':root' ? document.documentElement : document.querySelector(selector);
      out[key] = el ? getComputedStyle(el)[prop] ?? null : '(missing)';
    }
    return JSON.stringify(out);
  })()`);

/**
 * Create `page` from `blocks` through the plugin API and leave it rendered.
 *
 * Returns false when the window is not painting frames (screen locked, window
 * hidden): Logseq only re-renders on animation frames, so the page would never
 * appear and there is nothing to measure.
 *
 * OG often leaves blocks appended in quick succession unrendered — an empty
 * .ls-block with no content — until the page renders again; scrolling them into
 * view does not help. Measured on the code-block case: missing in 9 of 10
 * sessions without the round trip below, 0 of 3 with it; the task-marker case
 * hit the same race. A precondition for having something to measure, not a
 * retried assertion.
 */
async function renderPage(cdp, page, blocks) {
  const painting = await cdp.evaluate(
    `new Promise((r) => { requestAnimationFrame(() => r(true)); setTimeout(() => r(false), 2000); })`
  );
  if (!painting) return false;
  await cdp.evaluate(`(async () => {
    const api = window.logseq.api;
    await api.create_page(${JSON.stringify(page)}, {}, { redirect: true, createFirstBlock: false });
    for (const b of ${JSON.stringify(blocks)}) await api.append_block_in_page(${JSON.stringify(page)}, b);
    return true;
  })()`);
  await new Promise((r) => setTimeout(r, 1500));
  await cdp.evaluate(`location.hash = '#/all-pages'; true`);
  await new Promise((r) => setTimeout(r, 1500));
  await cdp.evaluate(`location.hash = ${JSON.stringify('#/page/' + encodeURIComponent(page))}; true`);
  return true;
}

const NOT_PAINTING = { skipped: 'the window is not painting frames (screen locked or window hidden)' };

const SETTINGS_STYLE = 'style[data-injected-style="adwaita-settings-gnome-adwaita-theme"]';

/**
 * Run `fn` with one plugin setting changed, then put it back.
 *
 * Goes through the host's own settings object, the path the settings panel
 * takes: it fires the plugin's onSettingsChanged, which re-injects the
 * settings sheet. `marker` is a string that sheet contains exactly when the
 * setting is on, so the waits are on the real re-injection, not a sleep.
 */
async function withSetting(cdp, key, value, marker, fn) {
  const set = async (v) => {
    await cdp.evaluate(`window.LSPluginCore.registeredPlugins.get('gnome-adwaita-theme').settings.set(${JSON.stringify(key)}, ${JSON.stringify(v)}); true`);
    await waitFor(cdp, `document.querySelector(${JSON.stringify(SETTINGS_STYLE)})?.textContent.includes(${JSON.stringify(marker)}) === ${Boolean(v)}`, {
      label: `the settings sheet to reflect ${key}=${v}`,
      timeoutMs: 10000,
    });
  };
  await set(value);
  try {
    return await fn();
  } finally {
    await set(false).catch(() => {});
  }
}

/** A real pointer click at an element's centre (CDP Input), not element.click(),
 *  which skips hit-testing and never opens a Radix menu. */
async function realClick(cdp, sel) {
  const [x, y] = await cdp.evaluateJson(`(() => { const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return JSON.stringify([b.left + b.width / 2, b.top + b.height / 2]); })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await cdp.call('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
}

/**
 * Every headerbar control's geometry in one round trip, plus the three ways a
 * control can be present and still unusable: overlapping another, unreachable
 * by a pointer, or sitting under a later window-drag region.
 *
 * Shared by the two headerbar cases — the sidebar's own open/closed layout, and
 * the layout Logseq's PDF viewer leaves behind when it takes the sidebar away.
 */
const measureHeader = (cdp) =>
  cdp.evaluateJson(`(() => {
  const r = (sel) => { const e = document.querySelector(sel); if (!e || !e.offsetParent) return null; const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom }; };
  const items = { toggle: r('#left-menu'), search: r('#search-button'), back: r('.navigation.nav-left'), fwd: r('.navigation.nav-right'), menu: r('.toolbar-dots-btn'), rside: r('.toggle-right-sidebar') };
  const present = Object.entries(items).filter(([, v]) => v);
  const overlaps = [];
  for (let i = 0; i < present.length; i++) for (let j = i + 1; j < present.length; j++) {
    const [a, A] = present[i], [b, B] = present[j];
    if (A.l < B.r - 0.5 && B.l < A.r - 0.5 && A.t < B.b && B.t < A.b) overlaps.push(a + '/' + b);
  }
  const mask = (sel) => { const e = document.querySelector(sel + ' .ui__icon'); if (!e) return null; const c = getComputedStyle(e, '::before'); return c.maskImage || c.webkitMaskImage; };
  return JSON.stringify({
    open: Boolean(document.querySelector('.ls-left-sidebar-open')),
    width: innerWidth,
    sidebar: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ls-left-sidebar-width')),
    title: getComputedStyle(document.querySelector('#head > .l'), '::after').content,
    titleFont: (() => { const c = getComputedStyle(document.querySelector('#head > .l'), '::after'); return { size: parseFloat(c.fontSize), weight: c.fontWeight }; })(),
    items, overlaps,
    masks: Object.fromEntries(['#left-menu', '.toggle-right-sidebar', '.toolbar-dots-btn', '.navigation.nav-left', '.navigation.nav-right'].map((s) => [s, mask(s)])),
    // Electron resolves -webkit-app-region in document order: a *later*
    // drag region covering a control turns a real mouse press there into
    // a window drag — invisible to elementFromPoint and to CDP input,
    // which both skip that step. Simulate it: controls under a later
    // drag region.
    dragged: (() => {
      const drag = [...document.querySelectorAll('*')].filter((d) => getComputedStyle(d).webkitAppRegion === 'drag');
      return Object.entries({ toggle: '#left-menu', search: '#search-button', back: '.navigation.nav-left', fwd: '.navigation.nav-right', menu: '.toolbar-dots-btn', rside: '.toggle-right-sidebar' })
        .filter(([, sel]) => document.querySelector(sel)?.offsetParent)
        .filter(([, sel]) => { const e = document.querySelector(sel); const b = e.getBoundingClientRect(); const x = b.left + b.width / 2, y = b.top + b.height / 2;
          return drag.some((d) => (e.compareDocumentPosition(d) & Node.DOCUMENT_POSITION_FOLLOWING) && !d.contains(e) && !e.contains(d) && (() => { const r = d.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; })()); })
        .map(([k]) => k);
    })(),
    // Which element a pointer at each control's centre actually reaches.
    blocked: Object.entries({ toggle: '#left-menu', search: '#search-button', back: '.navigation.nav-left', fwd: '.navigation.nav-right', menu: '.toolbar-dots-btn', rside: '.toggle-right-sidebar' })
      .filter(([, sel]) => document.querySelector(sel)?.offsetParent)
      .filter(([, sel]) => { const e = document.querySelector(sel); const b = e.getBoundingClientRect(); return !e.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)); })
      .map(([k]) => k),
  });
})()`);

/**
 * Open the seeded PDF asset and wait for Logseq's viewer, or report why not.
 *
 * Returns null when it opened, or a `{ skipped }` outcome when it did not.
 *
 * Logseq opens the viewer from its own click handler on the asset ref
 * (`e.target.dataset.href` -> `state/set-current-pdf!`). In this harness that
 * handler is racy: the block renders and the click lands — measured with both a
 * real CDP press and `.click()`, with no error thrown and `pdf/current` left
 * null — yet the viewer often does not mount, apparently because the seeded
 * block is not indexed the way a user-typed one is. It is the same family of
 * harness limit as the graph picker (#2).
 *
 * Skipping is safe here *because the theme cannot influence this step*: whether
 * `is-pdf-active` appears is decided entirely inside Logseq's handler, before a
 * single theme rule applies. Everything after it is measured.
 */
async function openSeededPdf(cdp, page) {
  const asset = '.asset-ref.is-pdf, .asset-ref-wrap[data-ext=pdf] a';
  if (!(await renderPage(cdp, page, ['![regression](../assets/regression.pdf)']))) return NOT_PAINTING;
  try {
    await waitFor(cdp, `Boolean(document.querySelector(${JSON.stringify(asset)}))`, {
      label: 'the PDF asset ref to render', timeoutMs: 15000,
    });
  } catch {
    return { skipped: 'the seeded PDF asset ref never rendered in this harness' };
  }
  await realClick(cdp, asset);
  try {
    await waitFor(cdp, `document.body.classList.contains('is-pdf-active')`, {
      label: 'the PDF viewer to open', timeoutMs: 15000,
    });
  } catch {
    return { skipped: "Logseq's asset-ref handler did not open the viewer for the seeded block (harness limit, not the theme)" };
  }
  return null;
}

/**
 * Put a case that switched to light back in dark, and hand over only once the
 * switch has settled: it starts colour transitions, and the case after the
 * autocomplete one measured header icons mid-fade (rgb 222, not 255).
 */
async function backToDark(cdp, session, applyTheme, setMode) {
  await setMode(session, 'dark').catch(() => {});
  await applyTheme(session, 'dark').catch(() => {});
  await waitFor(cdp, `!document.getAnimations().some((a) => a instanceof CSSTransition)`, {
    label: 'the colour transitions back to dark to finish', timeoutMs: 5000,
  }).catch(() => {});
}

/** Close the viewer, whatever state the case left it in. */
async function closePdf(cdp) {
  await cdp.evaluate(`(() => { const b = [...document.querySelectorAll('.extensions__pdf-toolbar button, .extensions__pdf-toolbar a')].pop(); b?.click(); return true; })()`).catch(() => {});
  await waitFor(cdp, `!document.body.classList.contains('is-pdf-active')`, { label: 'the PDF viewer to close', timeoutMs: 8000 }).catch(() => {});
}

export const cases = [
  {
    // First on purpose: nothing may have touched a setting yet.
    name: 'stored plugin settings win over the theme sheet once it is selected',
    async run({ cdp }) {
      await waitFor(
        cdp,
        `Boolean(document.querySelector('style[data-injected-style="adwaita-settings-gnome-adwaita-theme"]'))`,
        { label: 'the plugin to inject its settings stylesheet', timeoutMs: 20000 }
      );
      // Assert the COMPUTED value — what the user sees — not the settings
      // sheet's text. The text was right all along; the bug was that it lost:
      // Logseq appends the theme <link> after the plugin's <style> whenever a
      // theme is selected, and both declared --adw-gnome-accent on :root, so
      // the theme's own #3584e4 default won on order. The harness selects the
      // theme before this runs, which is exactly the losing sequence.
      const got = await cdp.evaluateJson(`(() => {
        const h = getComputedStyle(document.documentElement);
        const mini = document.querySelector('.window-controls .button.minimize');
        return JSON.stringify({
          gnomeAccent: h.getPropertyValue('--adw-gnome-accent').trim(),
          wcWidth: h.getPropertyValue('--adw-wc-width').trim(),
          minimize: mini ? getComputedStyle(mini).display : '(no minimize button)',
        });
      })()`);
      // STARTUP_SETTINGS seeds yellow and "close only" — non-defaults, so a
      // settings sheet that loses to the theme's defaults fails here.
      assert.equal(got.gnomeAccent, '#c88800', 'stored accent (yellow) lost to the theme sheet default');
      assert.equal(got.wcWidth, '44px', 'stored "close only" lost to the theme sheet default');
      if (got.minimize !== '(no minimize button)') {
        assert.equal(got.minimize, 'none', 'minimise must be hidden under "close only"');
      }
    },
  },

  {
    name: 'dark surfaces are Adwaita, not Logseq defaults',
    async run({ cdp }) {
      const got = await probe(cdp, {
        body: ['body', 'backgroundColor'],
        header: ['.cp__header', 'backgroundColor'],
        sidebar: ['.left-sidebar-inner', 'backgroundColor'],
        headerHeight: ['.cp__header', 'height'],
      });
      assert.equal(got.body, ADWAITA.dark.view, 'view background');
      // The content-side headerbar is flat — same colour as the view below it,
      // which is what makes it read as one merged GNOME headerbar.
      assert.equal(got.header, ADWAITA.dark.view, 'content headerbar must be flat');
      assert.equal(got.sidebar, ADWAITA.dark.sidebar, 'sidebar is the lighter surface');
      assert.ok(Math.abs(parseFloat(got.headerHeight) - 47) < 1, `headerbar ~47px, got ${got.headerHeight}`);
    },
  },

  {
    name: 'light surfaces invert correctly (sidebar darker than view)',
    async run({ cdp, applyTheme, setMode, session }) {
      await setMode(session, 'light');
      await applyTheme(session, 'light');
      const got = await probe(cdp, {
        body: ['body', 'backgroundColor'],
        sidebar: ['.left-sidebar-inner', 'backgroundColor'],
      });
      assert.equal(got.body, ADWAITA.light.view);
      // On light the sidebar is *darker* than the view, the reverse of dark —
      // anything that assumed "sidebar = lighter" comes out inverted here.
      assert.equal(got.sidebar, ADWAITA.light.sidebar);
      await setMode(session, 'dark');
      await applyTheme(session, 'dark');
    },
  },

  {
    name: 'accent precedence: Logseq’s shipped default yields, a chosen accent wins',
    async run({ cdp }) {
      const results = await cdp.evaluateJson(`(() => {
        const html = document.documentElement;
        const host = document.querySelector('.dark-theme') || document.body;
        const original = html.dataset.color;
        const out = {};
        for (const value of ['logseq', '', 'purple', 'orange']) {
          if (value === '') delete html.dataset.color; else html.dataset.color = value;
          const probe = document.createElement('div');
          host.appendChild(probe);
          probe.style.color = 'var(--adw-accent)';
          const accent = getComputedStyle(probe).color;
          probe.style.color = 'var(--lx-gray-03)';
          const surface = getComputedStyle(probe).color;
          probe.remove();
          out[value || 'unset'] = { accent, surface };
        }
        if (original === undefined) delete html.dataset.color; else html.dataset.color = original;
        return JSON.stringify(out);
      })()`);

      // Logseq ships data-color="logseq" already set, so treating it as a
      // choice made the plugin's accent setting inert; treating every
      // data-color as intentless made Logseq's own picker inert. Both halves:
      const adwaitaBlue = results.logseq.accent;
      assert.equal(results.unset.accent, adwaitaBlue, 'unset and the shipped default must agree');
      assert.notEqual(results.purple.accent, adwaitaBlue, 'a chosen purple must win');
      assert.notEqual(results.orange.accent, adwaitaBlue, 'a chosen orange must win');

      // Whatever the accent, surfaces stay Adwaita — Logseq re-tints its whole
      // neutral ramp with the accent, which turned reference cards warm brown.
      const surfaces = new Set(Object.values(results).map((r) => r.surface));
      assert.equal(surfaces.size, 1, `surfaces must not follow the accent, saw ${[...surfaces].join(' / ')}`);
    },
  },

  {
    name: 'the search dialog carries no accent-coloured edges',
    needs: ['graph'],
    async run({ cdp }) {
      await cdp.evaluate(`(() => {
        const b = document.getElementById('search-button');
        if (b) { b.click(); return true; }
        return false;
      })()`);
      await new Promise((r) => setTimeout(r, 1500));

      const got = await probe(cdp, {
        cmdk: ['.cp__cmdk', 'borderTopColor'],
        panel: ['.ui__modal-panel', 'borderTopColor'],
        hints: ['.cp__cmdk > .hints', 'borderTopColor'],
        html: [':root', 'backgroundColor'],
        inputOutline: ['.cp__cmdk input', 'outlineStyle'],
      });

      // Logseq's solarized palette paints these from --lx-accent-01 (#004152)
      // at a specificity the theme has to tie deliberately.
      for (const [key, value] of Object.entries(got)) {
        if (key === 'inputOutline' || value === '(missing)') continue;
        const rgb = parseRgb(value);
        if (!rgb) continue;
        const [r, g, b] = rgb.rgb.map((c) => c * 255);
        assert.ok(
          !(b > r + 12 && g > r + 10 && r < 110),
          `${key} is a solarized teal (${value}) — the [data-color] tie was lost`
        );
      }
      // The field is flush with the dialog's top edge, so its focus ring drew
      // over the panel's rounded corner and read as a coloured hairline.
      if (got.inputOutline !== '(missing)') {
        assert.equal(got.inputOutline, 'none', 'the cmdk field must not draw a focus ring');
      }
      await cdp.evaluate(`(() => { document.querySelector('.cp__cmdk') && document.body.click(); return true; })()`);
    },
  },

  {
    name: 'sidebar dividers match GNOME Files: 1px, inset to the row highlights',
    needs: ['graph'],
    async run({ cdp }) {
      const got = await cdp.evaluateJson(`(() => {
        const menu = document.getElementById('left-menu');
        if (menu && !document.querySelector('.ls-left-sidebar-open')) menu.click();
        return new Promise((resolve) => setTimeout(() => {
          const side = document.getElementById('left-sidebar');
          const items = [...document.querySelectorAll('#left-sidebar .nav-content-item')];
          const pill = document.querySelector('#left-sidebar .left-sidebar-inner a.item');
          const sideRect = side ? side.getBoundingClientRect() : null;
          resolve(JSON.stringify({
            sidebarWidth: sideRect ? Math.round(sideRect.width) : null,
            pillInset: pill && sideRect ? Math.round(pill.getBoundingClientRect().x - sideRect.x) : null,
            declaredInset: side ? getComputedStyle(side).getPropertyValue('--adw-sidebar-divider-inset').trim() : null,
            dividers: items.map((el) => {
              const cs = getComputedStyle(el);
              return {
                image: cs.backgroundImage.slice(0, 40),
                position: cs.backgroundPosition,
                size: cs.backgroundSize,
                borderTopWidth: cs.borderTopWidth,
              };
            }),
          }));
        }, 1200));
      })()`);

      assert.ok(got.dividers.length > 0, 'no .nav-content-item sections found');
      const painted = got.dividers.filter((d) => d.image !== 'none');
      assert.ok(painted.length > 0, 'no section paints a divider');

      const declared = parseFloat(got.declaredInset);
      for (const d of painted) {
        assert.match(d.image, /linear-gradient/, 'divider is drawn as a gradient, not a border');
        assert.ok(d.size.includes('1px'), `divider must be 1px tall, got ${d.size}`);
        // A border would span the full box; Files insets its divider instead.
        // The invariant the theme controls is that the painted inset equals the
        // declared token — NOT that it matches the row pills, because the pill
        // inset depends on which plugins are loaded (22px stock, 14px with
        // logseq-awesome-ui restyling the sidebar).
        assert.ok(
          Math.abs(parseFloat(d.position) - declared) <= 1,
          `divider painted at ${d.position} but the token declares ${got.declaredInset}`
        );
        assert.equal(parseFloat(d.borderTopWidth), 0, 'the plugin-drawn full-width border must be cleared');
      }
    },
  },

  {
    name: 'sidebar section headers share the sidebar background',
    async run({ cdp }) {
      const got = await cdp.evaluateJson(`(() => {
        const menu = document.getElementById('left-menu');
        if (menu && !document.querySelector('.ls-left-sidebar-open')) menu.click();
        return new Promise((resolve) => setTimeout(() => {
          const inner = document.querySelector('#left-sidebar .left-sidebar-inner');
          const headers = [...document.querySelectorAll('#left-sidebar .hd, #left-sidebar .nav-content-item .header')];
          resolve(JSON.stringify({
            sidebar: inner ? getComputedStyle(inner).backgroundColor : null,
            headers: headers.map((h) => ({ text: (h.innerText || '').trim().slice(0, 20), bg: getComputedStyle(h).backgroundColor })),
          }));
        }, 1000));
      })()`);
      // Nothing rendered means nothing proven — say so instead of passing.
      if (!got.headers.length) return { skipped: 'no sidebar section headers rendered on this build' };

      // Logseq 2.x redeclares --left-sidebar-bg-color on an element between
      // <html> and the sidebar, and its headers paint from that variable — so
      // they came out as darker blocks. A header may be transparent or match
      // the sidebar; anything else reads as a non-native box.
      const off = got.headers.filter(
        (h) => h.bg !== 'rgba(0, 0, 0, 0)' && h.bg !== 'transparent' && h.bg !== got.sidebar
      );
      assert.deepEqual(
        off,
        [],
        `section headers painted differently from the sidebar (${got.sidebar}):\n` +
          off.map((h) => `  "${h.text}": ${h.bg}`).join('\n')
      );
    },
  },

  {
    name: 'ghost and header buttons hover grey, never accent-tinted',
    async run({ cdp }) {
      // Logseq's teal hover rule is
      //   html[data-theme=dark][data-color=logseq] .ui__button.as-ghost:hover
      // and 2.x only renders its header actions as .as-ghost with a graph
      // open, which a fresh profile does not have. So add one synthetic ghost
      // button carrying the real classes: the rule does not care where it sits,
      // and what is under test is the theme's cascade against Logseq's own CSS,
      // not Logseq's DOM. Real buttons are checked too, whenever present.
      await cdp.evaluate(`(() => {
        const b = document.createElement('button');
        b.className = 'ui__button as-ghost';
        b.dataset.button = 'icon';
        b.id = 'adwaita-test-ghost';
        (document.querySelector('.cp__header') || document.body).appendChild(b);
        return true;
      })()`);
      try {
        const doc = await cdp.call('DOM.getDocument', { depth: -1 });
        await cdp.call('CSS.enable');
        const { nodeIds } = await cdp.call('DOM.querySelectorAll', {
          nodeId: doc.root.nodeId,
          selector: '.ui__button.as-ghost, .cp__header .ui__button, .cp__header .button',
        });

        const hoverBg = async (nodeId) => {
          await cdp.call('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
          // Reading the computed style straight after forcing :hover can
          // return the pre-hover value — observed: 'transparent' for a button
          // whose hover is white 6%. Matching styles forces the recalc first.
          await cdp.call('CSS.getMatchedStylesForNode', { nodeId });
          const { computedStyle } = await cdp.call('CSS.getComputedStyleForNode', { nodeId });
          await cdp.call('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
          return computedStyle.find((p) => p.name === 'background-color')?.value ?? '';
        };

        const tinted = [];
        for (const nodeId of nodeIds) {
          const bg = await hoverBg(nodeId);
          const m = /rgba?\((\d+), (\d+), (\d+)/.exec(bg);
          // --lx-accent-01 in the solarized palette is a teal: blue and green
          // well above red. A GNOME flat button hovers neutral.
          if (m && +m[3] > +m[1] + 12 && +m[2] > +m[1] + 10) tinted.push(bg);
        }
        assert.ok(nodeIds.length > 0, 'no buttons checked — the synthetic ghost failed to insert');
        assert.deepEqual(tinted, [], `buttons hover accent-tinted: ${[...new Set(tinted)].join(', ')}`);

        // "Not teal" is not the whole requirement — a ghost button should
        // hover to the Adwaita hover grey, not to nothing.
        const { nodeId: ghostId } = await cdp.call('DOM.querySelector', {
          nodeId: doc.root.nodeId,
          selector: '#adwaita-test-ghost',
        });
        const expected = await cdp.evaluate(`(() => {
          const p = document.createElement('div');
          document.body.appendChild(p);
          p.style.backgroundColor = 'var(--adw-hover)';
          const v = getComputedStyle(p).backgroundColor;
          p.remove();
          return v;
        })()`);
        assert.equal(await hoverBg(ghostId), expected, 'a ghost button must hover to --adw-hover');
      } finally {
        await cdp.evaluate(`(() => { document.getElementById('adwaita-test-ghost')?.remove(); return true; })()`);
      }
    },
  },

  {
    name: 'accent text clears AA against the live surfaces',
    async run({ cdp }) {
      const got = await cdp.evaluateJson(`(() => {
        const host = document.querySelector('.dark-theme') || document.body;
        const probe = document.createElement('div');
        host.appendChild(probe);
        const read = (v) => { probe.style.color = v; return getComputedStyle(probe).color; };
        const out = { accent: read('var(--adw-accent)'), view: read('var(--adw-view-bg)'), sidebar: read('var(--adw-sidebar-bg)') };
        probe.remove();
        return JSON.stringify(out);
      })()`);
      // --adw-accent computes to oklab() here: it is derived with relative
      // colour syntax, which Chromium does not flatten to rgb().
      const rgb = (v) => parseColor(v)?.rgb;
      for (const surface of ['view', 'sidebar']) {
        const ratio = contrastRatio(rgb(got.accent), rgb(got[surface]));
        assert.ok(ratio >= 4.5, `accent on ${surface}: ${ratio.toFixed(2)}:1 (AA needs 4.5)`);
      }
    },
  },

  {
    // Last on purpose: it creates a page and navigates to it. It needs no
    // seeded graph — the API writes into whatever graph is open, demo included.
    name: 'task markers are accent text at full opacity, and hover to the accent hover',
    async run({ cdp, target }) {
      const page = 'adwaita task markers';
      const markers = ['TODO', 'DOING', 'LATER', 'NOW', 'WAITING'];
      if (!(await renderPage(cdp, page, markers.map((m) => m + ' task')))) return NOT_PAINTING;
      try {
        await waitFor(cdp, `document.querySelectorAll('.block-content .block-marker').length >= ${markers.length}`, {
          label: 'the task blocks to render',
          timeoutMs: 15000,
        });
      } catch (err) {
        // OG is known to render .block-marker, so none there is a failure.
        // Another build may mark tasks up differently: say so, never pass.
        if (target.id === 'og') throw err;
        return { skipped: 'no .block-marker rendered — this build marks tasks up differently' };
      }

      const got = await cdp.evaluateJson(`(() => {
        const host = document.querySelector('.dark-theme') || document.body;
        const probe = document.createElement('div');
        host.appendChild(probe);
        const read = (v) => { probe.style.color = v; return getComputedStyle(probe).color; };
        const tokens = { accent: read('var(--adw-accent)'), hover: read('var(--adw-accent-hover)') };
        probe.remove();
        const markers = [...document.querySelectorAll('.block-content .block-marker')].map((el) => ({
          text: el.textContent.trim(), color: getComputedStyle(el).color, opacity: getComputedStyle(el).opacity,
        }));
        return JSON.stringify({ tokens, markers });
      })()`);
      for (const m of got.markers) {
        assert.equal(m.color, got.tokens.accent, `${m.text} marker colour`);
        assert.equal(m.opacity, '1', `${m.text} marker must not be dimmed (Logseq's .7 fails AA)`);
      }

      // The switchable ones are links; the theme's rule outranks Logseq's own
      // hover, so force :hover and check the cue survived.
      await cdp.call('DOM.enable');
      await cdp.call('CSS.enable');
      const { root } = await cdp.call('DOM.getDocument', { depth: 0 });
      const { nodeId } = await cdp.call('DOM.querySelector', { nodeId: root.nodeId, selector: '.block-content .marker-switch' });
      assert.ok(nodeId, 'no switchable (.marker-switch) marker rendered');
      await cdp.call('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
      // Logseq transitions link colour, so a read straight after forcing
      // :hover lands mid-fade. Wait for two equal reads, then assert exactly.
      let hovered;
      try {
        let previous;
        for (const deadline = Date.now() + 3000; Date.now() < deadline; previous = hovered) {
          await new Promise((r) => setTimeout(r, 100));
          hovered = await cdp.evaluate(`getComputedStyle(document.querySelector('.block-content .marker-switch')).color`);
          if (hovered === previous) break;
        }
      } finally {
        await cdp.call('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
      }
      assert.equal(hovered, got.tokens.hover, 'hovered marker colour');
    },
  },

  {
    // Creates a page and navigates, like the task-marker case above.
    name: 'text colours: code blocks, highlights and prose follow the Adwaita scheme',
    async run({ cdp, target }) {
      const page = 'adwaita text colours';
      const fence = '`'.repeat(3);
      const blocks = [
        '## A heading',
        'inline `code` and ==marked== text',
        '> a quote',
        `${fence}js\nconst x = 42; // note\nfunction f() { return "s"; }\n${fence}`,
        `${fence}json\n{"key": "value"}\n${fence}`,
      ];
      if (!(await renderPage(cdp, page, blocks))) return NOT_PAINTING;
      try {
        await waitFor(cdp, `Boolean(document.querySelector('.CodeMirror .cm-keyword'))`, {
          label: 'the code block to render',
          timeoutMs: 15000,
        });
      } catch (err) {
        if (target.id === 'og') throw err;
        return { skipped: 'no CodeMirror code block rendered — this build marks code up differently' };
      }

      const got = await cdp.evaluateJson(`(() => {
        const host = document.querySelector('.dark-theme, .light-theme') || document.body;
        const probe = document.createElement('div');
        host.appendChild(probe);
        const fg = (v) => { probe.style.color = v; return getComputedStyle(probe).color; };
        const bg = (v) => { probe.style.backgroundColor = v; return getComputedStyle(probe).backgroundColor; };
        const tokens = {
          teal: fg('var(--adw-text-teal)'), violet: fg('var(--adw-text-violet)'), orange: fg('var(--adw-text-orange)'),
          blue: fg('var(--adw-text-blue)'), grey: fg('var(--adw-text-grey)'), gray11: fg('var(--adw-gray-11)'),
          gray02: bg('var(--adw-gray-02)'), markFg: fg('var(--adw-mark-fg)'), markBg: bg('var(--adw-mark-bg)'),
          fg: fg('var(--adw-fg)'),
        };
        probe.remove();
        const el = (sel) => document.querySelector(sel);
        const cs = (sel) => { const e = el(sel); return e ? getComputedStyle(e) : null; };
        const cm = cs('.CodeMirror');
        return JSON.stringify({
          tokens,
          surface: { bg: cm.backgroundColor, fg: cm.color },
          code: Object.fromEntries(['keyword', 'def', 'number', 'comment', 'string', 'operator'].map((t) => {
            const c = cs('.CodeMirror .cm-' + t);
            return [t, c ? { color: c.color, weight: c.fontWeight } : null];
          })),
          jsonKey: cs('.CodeMirror .cm-string.cm-property')?.color,
          mark: { fg: cs('.ls-block mark')?.color, bg: cs('.ls-block mark')?.backgroundColor },
          heading: cs('.ls-block h2')?.color,
          // OG: h1.title; Logseq 2.x renders the title as a block.
          pageTitle: cs('#main-content-container h1.title, #main-content-container .ls-page-title .block-title-wrap')?.color,
          inlineCode: cs('.ls-block :not(pre) > code')?.color,
          quoteBorder: cs('.ls-block blockquote')?.borderLeftColor,
        });
      })()`);
      const t = got.tokens;

      // The code block is an Adwaita surface, not solarized teal or cream.
      assert.deepEqual(got.surface, { bg: t.gray02, fg: t.gray11 }, 'code block surface');
      const want = { keyword: t.orange, def: t.blue, number: t.violet, comment: t.grey, string: t.teal, operator: t.gray11 };
      for (const [token, colour] of Object.entries(want)) {
        assert.ok(got.code[token], `no .cm-${token} rendered — the sample code changed?`);
        assert.equal(got.code[token].color, colour, `.cm-${token} colour`);
      }
      assert.equal(got.code.keyword.weight, '700', 'keywords are bold, as def:statement is');
      assert.ok(got.jsonKey, 'no JSON key rendered — CodeMirror no longer marks it cm-string cm-property?');
      assert.equal(got.jsonKey, t.violet, 'JSON key colour (json:keyname is def:constant)');

      assert.deepEqual(got.mark, { fg: t.markFg, bg: t.markBg }, '==highlight== colours');
      // Page titles (and journal dates, the same h1.title) take Text Editor's
      // body-text grey under either setting.
      assert.equal(got.pageTitle, t.gray11, 'page title');

      // The harness seeds the non-default "Text Editor" choice, so the settings
      // sheet has to beat the theme's quiet defaults for these to pass.
      assert.equal(STARTUP_SETTINGS.textColours, TEXT_COLOURS.textEditor, 'this case assumes the harness seeds "Text Editor"');
      assert.equal(got.heading, t.teal, 'block heading');
      assert.equal(got.inlineCode, t.violet, 'inline code');
      assert.equal(got.quoteBorder, t.grey, 'quote bar');
    },
  },

  {
    // Issue #21: 2.x's block context menu is 280px wide and clips overflow;
    // with the general button padding its eight heading buttons ran past the
    // edge and "Remove heading" was cut off. Check every one can be clicked.
    name: 'block context menu: every heading button fits inside the menu and is reachable',
    async run({ cdp }) {
      const page = 'adwaita heading menu';
      if (!(await renderPage(cdp, page, ['a block to give a heading']))) return NOT_PAINTING;
      await waitFor(cdp, `Boolean([...document.querySelectorAll('.ls-block')].find((b) => b.textContent.trim() === 'a block to give a heading'))`, {
        label: 'the block to render',
        timeoutMs: 15000,
      });
      const [x, y] = await cdp.evaluateJson(`(() => {
        const b = [...document.querySelectorAll('.ls-block')].find((e) => e.textContent.trim() === 'a block to give a heading');
        const r = b.querySelector('.bullet-container').getBoundingClientRect();
        return JSON.stringify([r.left + r.width / 2, r.top + r.height / 2]);
      })()`);
      // A right-click on the bullet opens the block menu; the first one after
      // navigation is sometimes swallowed while the page settles, so re-press
      // until the menu is there (a precondition, not a retried assertion).
      for (let i = 0; i < 10; i++) {
        if (await cdp.evaluate(`Boolean(document.querySelector('[title="Remove heading"]'))`)) break;
        for (const type of ['mousePressed', 'mouseReleased']) await cdp.call('Input.dispatchMouseEvent', { type, x, y, button: 'right', clickCount: 1 });
        await new Promise((r) => setTimeout(r, 800));
      }
      try {
        const got = await cdp.evaluateJson(`(() => {
          const remove = document.querySelector('[title="Remove heading"]');
          if (!remove) return JSON.stringify(null);
          const buttons = [...remove.parentElement.children];
          // The nearest ancestor that clips its content is what hides an overflowing button.
          let clip = remove.parentElement;
          while (clip && getComputedStyle(clip).overflow === 'visible') clip = clip.parentElement;
          const c = (clip ?? document.documentElement).getBoundingClientRect();
          return JSON.stringify(buttons.map((b) => {
            const r = b.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return { title: b.getAttribute('title'), inside: r.left >= c.left - 0.5 && r.right <= c.right + 0.5, reachable: Boolean(hit && b.contains(hit)), width: Math.round(r.width) };
          }));
        })()`);
        assert.ok(got, 'the block context menu never opened, or has no "Remove heading" button');
        assert.ok(got.length >= 8, `expected H1-H6, auto and remove; found ${got.map((b) => b.title).join(', ')}`);
        const bad = got.filter((b) => !b.inside || !b.reachable).map((b) => `${b.title} (inside: ${b.inside}, reachable: ${b.reachable}, ${b.width}px)`);
        assert.deepEqual(bad, [], 'heading buttons cut off by the menu');
      } finally {
        await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      }
    },
  },

  {
    // Issue #23: in dark, 2.x painted the autocomplete's chosen row gray-04,
    // which is the popover's own colour, so nothing showed which row Enter
    // picks. Type into a real editor and measure the popup that opens.
    name: 'editor autocomplete: the chosen row stands out from the popover, in dark and light',
    async run({ cdp, session, applyTheme, setMode }) {
      const key = async (k, code, text) => {
        await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, ...(text ? { text } : {}) });
        await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code });
        // Paced like typing. Sent back to back, before the editor had focus,
        // they were all lost; the focus wait below is the other half.
        await new Promise((r) => setTimeout(r, 150));
      };
      const results = {};
      try {
        for (const mode of ['dark', 'light']) {
          if (mode === 'light') {
            await setMode(session, 'light');
            await applyTheme(session, 'light');
          }
          const page = `adwaita autocomplete ${mode}`;
          if (!(await renderPage(cdp, page, ['link here: ']))) return NOT_PAINTING;
          const block = `[...document.querySelectorAll('.ls-block .block-content')].find((b) => b.textContent.trim() === 'link here:')`;
          await waitFor(cdp, `Boolean(${block})`, { label: 'the block to render', timeoutMs: 15000 });
          const [x, y] = await cdp.evaluateJson(`(() => { const r = ${block}.getBoundingClientRect(); return JSON.stringify([r.right - 4, r.top + r.height / 2]); })()`);
          // As with the context menu, a click right after navigation is
          // sometimes swallowed: re-press until the editor has focus (a
          // precondition, not a retried assertion).
          for (let i = 0; i < 10; i++) {
            if (await cdp.evaluate(`document.activeElement?.tagName === 'TEXTAREA'`)) break;
            for (const type of ['mousePressed', 'mouseReleased']) await cdp.call('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
            await new Promise((r) => setTimeout(r, 800));
          }
          await waitFor(cdp, `document.activeElement?.tagName === 'TEXTAREA'`, { label: 'the block editor to take focus', timeoutMs: 2000 });
          await key('End', 'End');
          // `[[` opens the page search. OG lists nothing until there is a
          // query; "content" matches a page in both builds' harness graphs.
          for (const ch of '[[') await key('[', 'BracketLeft', ch);
          for (const ch of 'content') await key(ch, `Key${ch.toUpperCase()}`, ch);
          await waitFor(cdp, `Boolean(document.querySelector('#ui__ac-inner .menu-link.chosen'))`, {
            label: 'the autocomplete popup with a chosen row', timeoutMs: 8000,
          });
          results[mode] = await cdp.evaluateJson(`(() => {
            const ac = document.querySelector('#ui__ac-inner');
            const clear = (c) => /^rgba\\(0, 0, 0, 0\\)$|^transparent$/.test(c);
            let pop = ac;
            while (pop && clear(getComputedStyle(pop).backgroundColor)) pop = pop.parentElement;
            return JSON.stringify({
              popover: getComputedStyle(pop).backgroundColor,
              chosen: getComputedStyle(ac.querySelector('.menu-link.chosen')).backgroundColor,
              hover: getComputedStyle(document.documentElement).getPropertyValue('--adw-hover').trim(),
            });
          })()`);
          for (let i = 0; i < 2; i++) await key('Escape', 'Escape');
        }
      } finally {
        for (let i = 0; i < 2; i++) await key('Escape', 'Escape').catch(() => {});
        await backToDark(cdp, session, applyTheme, setMode);
      }
      for (const [mode, got] of Object.entries(results)) {
        const popover = parseColor(got.popover).rgb;
        const chosen = over(parseColor(got.chosen), popover);
        const hover = over(parseColor(got.hover), popover);
        const diff = (a, b) => Math.max(...a.map((c, i) => Math.abs(c - b[i]))) * 255;
        assert.ok(diff(chosen, popover) >= 8, `${mode}: chosen row ${toHex(chosen)} is invisible on the popover ${toHex(popover)}`);
        assert.ok(diff(chosen, hover) < 1.5, `${mode}: chosen row ${toHex(chosen)} should be the menu hover ${toHex(hover)}`);
      }
    },
  },

  {
    // 2.x's Radix menus mark the item the keyboard is on with data-highlighted.
    // Logseq painted it solarized teal under its shipped data-color="logseq",
    // and the popover's own colour (invisible) under any accent picked in
    // Logseq. Arrow into the real block menu under both, in dark and light.
    // OG's menus are not Radix and ArrowDown does not move into them.
    name: 'menus: the keyboard-highlighted item is the menu hover, whatever Logseq accent',
    only: ['db'],
    async run({ cdp, session, applyTheme, setMode }) {
      const key = async (k, vk) => {
        for (const type of ['keyDown', 'keyUp']) await cdp.call('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: vk });
        await new Promise((r) => setTimeout(r, 300));
      };
      const original = await cdp.evaluate(`document.documentElement.dataset.color ?? null`);
      const results = {};
      try {
        for (const mode of ['dark', 'light']) {
          if (mode === 'light') {
            await setMode(session, 'light');
            await applyTheme(session, 'light');
          }
          const page = `adwaita menu keys ${mode}`;
          if (!(await renderPage(cdp, page, ['a block with a menu']))) return NOT_PAINTING;
          const bullet = `[...document.querySelectorAll('.ls-block')].find((b) => b.textContent.trim() === 'a block with a menu')?.querySelector('.bullet-container')`;
          await waitFor(cdp, `Boolean(${bullet})`, { label: 'the block to render', timeoutMs: 15000 });
          for (const color of ['logseq', 'purple']) {
            await cdp.evaluate(`document.documentElement.dataset.color = ${JSON.stringify(color)}; true`);
            const [x, y] = await cdp.evaluateJson(`(() => { const r = ${bullet}.getBoundingClientRect(); return JSON.stringify([r.left + r.width / 2, r.top + r.height / 2]); })()`);
            // As in the heading-menu case, the first right-click after
            // navigation is sometimes swallowed: re-press until the menu is
            // there (a precondition, not a retried assertion).
            for (let i = 0; i < 10; i++) {
              if (await cdp.evaluate(`Boolean(document.querySelector('.ui__dropdown-menu-content .ui__dropdown-menu-item'))`)) break;
              for (const type of ['mousePressed', 'mouseReleased']) await cdp.call('Input.dispatchMouseEvent', { type, x, y, button: 'right', clickCount: 1 });
              await new Promise((r) => setTimeout(r, 800));
            }
            // Pointer off the menu, so only the keyboard decides the highlight.
            await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
            await key('ArrowDown', 40);
            results[`${mode}/${color}`] = await cdp.evaluateJson(`(() => {
              const item = document.querySelector('.ui__dropdown-menu-content .ui__dropdown-menu-item[data-highlighted]');
              if (!item) return JSON.stringify(null);
              const root = getComputedStyle(document.documentElement);
              return JSON.stringify({
                text: item.textContent.trim().slice(0, 30),
                bg: getComputedStyle(item).backgroundColor,
                fg: getComputedStyle(item).color,
                popover: getComputedStyle(item.closest('.ui__dropdown-menu-content')).backgroundColor,
                hover: root.getPropertyValue('--adw-hover').trim(),
                adwFg: root.getPropertyValue('--adw-fg').trim(),
              });
            })()`);
            await key('Escape', 27);
            await key('Escape', 27);
          }
        }
      } finally {
        await cdp.evaluate(`(() => { const o = ${JSON.stringify(original)}; if (o === null) delete document.documentElement.dataset.color; else document.documentElement.dataset.color = o; return true; })()`).catch(() => {});
        await backToDark(cdp, session, applyTheme, setMode);
      }
      for (const [when, got] of Object.entries(results)) {
        assert.ok(got, `${when}: ArrowDown highlighted no item in the block menu`);
        const popover = parseColor(got.popover).rgb;
        const bg = over(parseColor(got.bg), popover);
        const hover = over(parseColor(got.hover), popover);
        const diff = (a, b) => Math.max(...a.map((c, i) => Math.abs(c - b[i]))) * 255;
        assert.ok(diff(bg, hover) < 1.5, `${when}: "${got.text}" is ${toHex(bg)}, not the menu hover ${toHex(hover)} on ${toHex(popover)}`);
        assert.ok(diff(bg, popover) >= 8, `${when}: "${got.text}" ${toHex(bg)} is invisible on the popover ${toHex(popover)}`);
        const fg = over(parseColor(got.fg), popover), adwFg = over(parseColor(got.adwFg), popover);
        assert.ok(diff(fg, adwFg) < 1.5, `${when}: "${got.text}" text ${toHex(fg)}, not the foreground ${toHex(adwFg)}`);
      }
    },
  },

  {
    // GNOME Files has no grey text or icons in its headerbar or sidebar. Logseq
    // greys some at specificities the theme's general rules lose to — plugin
    // toolbar icons, the sidebar's keyboard-shortcut tiles — so check every
    // visible one rather than a list of known offenders.
    name: 'headerbar and sidebar text is the full foreground; sidebar row icons are dimmed like Files',
    async run({ cdp }) {
      const got = await cdp.evaluateJson(`(() => {
        const probe = document.createElement('div');
        document.body.appendChild(probe);
        probe.style.color = 'var(--adw-fg)';
        const fg = getComputedStyle(probe).color;
        probe.remove();
        const grey = [];
        for (const e of document.querySelectorAll('#left-sidebar *, .cp__header *')) {
          if (!e.offsetParent) continue;   // not rendered
          const hasText = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
          if (!hasText && !e.matches('.ti, svg')) continue;
          const c = getComputedStyle(e).color;
          if (c !== fg) grey.push(e.tagName.toLowerCase() + '.' + String(e.className?.baseVal ?? e.className).trim().split(/\\s+/).slice(0, 3).join('.') + ' ' + c);
        }
        // Row icons are dimmed with opacity, as GNOME Files does (0.7).
        const icons = [...document.querySelectorAll('#left-sidebar .left-sidebar-inner :is(a.item, .nav-content-item .header, .favorite-item, .recent-item) .ui__icon')]
          .filter((e) => e.offsetParent)
          .map((e) => ({ icon: String(e.className).trim().split(/\\s+/).slice(1, 3).join('.'), opacity: getComputedStyle(e).opacity }));
        return JSON.stringify({ fg, grey: [...new Set(grey)], icons });
      })()`);
      assert.deepEqual(got.grey, [], 'not the full foreground (' + got.fg + '):\n  ' + got.grey.join('\n  '));
      assert.ok(got.icons.length > 0, 'no sidebar row icons rendered');
      const undimmed = got.icons.filter((i) => i.opacity !== '0.7');
      assert.deepEqual(undimmed, [], 'sidebar row icons must be at 0.7, as in Files');
    },
  },

  {
    // A computed font-family is only the declared list; CSS.getPlatformFontsForNode
    // reports the face Chromium actually drew. Logseq 2.x names Inter on its
    // shortcut keys (the sidebar's "G J"), which beats the font the theme sets
    // on their containers, and ships Inter as a web font, so it renders.
    // Checked on every visible text owner rather than a list of known offenders.
    name: 'interface text renders in Adwaita Sans, code in Adwaita Mono',
    async run({ cdp }) {
      const owners = await cdp.evaluateJson(`(() => {
        const out = [];
        let i = 0;
        for (const e of document.querySelectorAll('#head *, #left-sidebar *, #main-content-container *')) {
          if (!e.offsetParent) continue;
          const text = [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
          if (!text) continue;
          const family = getComputedStyle(e).fontFamily;
          if (/tabler|icon/i.test(family)) continue;   // icon fonts draw icons, not text
          e.setAttribute('data-adw-font-probe', String(i++));
          out.push({
            id: e.tagName.toLowerCase() + '.' + String(e.className?.baseVal ?? e.className).trim().split(/\\s+/).slice(0, 3).join('.'),
            text: text.slice(0, 16),
            mono: Boolean(e.closest('code, pre, .font-mono, .CodeMirror, .cm-editor')),
            first: family.split(',')[0].trim().replace(/^["']|["']$/g, ''),
            letters: /[A-Za-z0-9]/.test(text),
          });
        }
        return JSON.stringify(out);
      })()`);
      assert.ok(owners.length > 10, `only ${owners.length} visible text owners found`);
      await cdp.call('DOM.enable');
      await cdp.call('CSS.enable');
      const { root } = await cdp.call('DOM.getDocument', { depth: 0 });
      const { nodeIds } = await cdp.call('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '[data-adw-font-probe]' });
      const wrong = [];
      try {
        for (const nodeId of nodeIds) {
          const attrs = (await cdp.call('DOM.getAttributes', { nodeId })).attributes;
          const o = owners[Number(attrs[attrs.indexOf('data-adw-font-probe') + 1])];
          const want = o.mono ? 'Adwaita Mono' : 'Adwaita Sans';
          const { fonts } = await cdp.call('CSS.getPlatformFontsForNode', { nodeId });
          const faces = fonts.map((f) => f.familyName);
          // Symbols Adwaita lacks (⌘, arrows, emoji) may fall back; letters may not.
          if (o.first !== want || (o.letters && fonts.length && !faces.includes(want))) {
            wrong.push(`${o.id} "${o.text}": declared ${o.first}, rendered ${faces.join(' + ') || '(none)'}`);
          }
        }
      } finally {
        await cdp.evaluate(`document.querySelectorAll('[data-adw-font-probe]').forEach((e) => e.removeAttribute('data-adw-font-probe')); true`);
      }
      assert.deepEqual([...new Set(wrong)], [], `${owners.length} text owners; not in the Adwaita font:\n  ` + [...new Set(wrong)].join('\n  '));
    },
  },

  {
    // nautilus-window.ui / nautilus-toolbar.ui: the sidebar header holds Search,
    // the app name and the Main Menu; the content header starts with the
    // sidebar toggle and Back/Forward. Checked by geometry in both sidebar states.
    name: 'headerbar is laid out like GNOME Files, sidebar open and closed',
    async run({ cdp }) {
      const measure = () => measureHeader(cdp);
      // A real pointer click at the button's centre (CDP Input), not
      // element.click(): the latter bypasses hit-testing, and the toggle once
      // sat under .r's layer — clickable by script, dead to the mouse.
      const click = (sel) => realClick(cdp, sel);
      const setOpen = async (want) => {
        const open = await cdp.evaluate(`Boolean(document.querySelector('.ls-left-sidebar-open'))`);
        if (open !== want) await click('#left-menu');
        await waitFor(cdp, `Boolean(document.querySelector('.ls-left-sidebar-open')) === ${want}`, { label: `sidebar ${want ? 'open' : 'closed'}`, timeoutMs: 5000 });
        await new Promise((r) => setTimeout(r, 600)); // the header's own padding transition
      };
      const wasOpen = await cdp.evaluate(`Boolean(document.querySelector('.ls-left-sidebar-open'))`);
      try {
        await setOpen(false);
        const closed = await measure();
        if (closed.width < 640) return { skipped: `window is ${closed.width}px; the docked layout starts at 640px` };
        for (const [sel, m] of Object.entries(closed.masks)) assert.match(m ?? '', /data:image\/svg\+xml/, `${sel} draws an Adwaita icon`);
        assert.deepEqual(closed.overlaps, [], 'closed: header controls overlap');
        assert.deepEqual(closed.blocked, [], 'closed: controls a pointer cannot reach');
        assert.deepEqual(closed.dragged, [], 'closed: controls under a later window-drag region (a real press drags the window)');
        assert.equal(closed.title, 'none', 'closed: no sidebar title');
        assert.ok(closed.items.toggle.l < 12, 'closed: the toggle starts the bar');
        // Search goes with the sidebar (Files' "Search Everywhere" lives in its
        // sidebar header), so Back sits one 6px gap after the toggle. The tight
        // bound also catches an empty search wrapper left behind in .l.
        assert.equal(closed.items.search, null, 'closed: search is hidden with the sidebar');
        assert.ok(closed.items.back.l > closed.items.toggle.r && closed.items.back.l < closed.items.toggle.r + 12, 'closed: Back follows the toggle');
        assert.ok(closed.items.fwd.l >= closed.items.back.r - 0.5, 'closed: Forward follows Back');
        // Files' pattern: the main menu belongs to the sidebar and is hidden with
        // it — not moved to the other end of the bar.
        assert.equal(closed.items.menu, null, 'closed: the main menu is hidden with the sidebar');

        await setOpen(true);
        const open = await measure();
        const edge = open.sidebar;
        assert.deepEqual(open.overlaps, [], 'open: header controls overlap');
        assert.deepEqual(open.blocked, [], 'open: controls a pointer cannot reach');
        assert.deepEqual(open.dragged, [], 'open: controls under a later window-drag region (a real press drags the window)');
        // Every header icon button is GTK's 32px square, in both builds — Logseq
        // 2.x's content-box ghost buttons once came out 52x42.
        const offSize = Object.entries(open.items).filter(([, b]) => b && (Math.abs(b.r - b.l - 32) > 1.5 || Math.abs(b.b - b.t - 32) > 1.5)).map(([k, b]) => `${k} ${Math.round(b.r - b.l)}x${Math.round(b.b - b.t)}`);
        assert.deepEqual(offSize, [], 'header icon buttons must be 32x32');
        assert.equal(open.title, '"Logseq"', 'open: the sidebar header carries the app name');
        // libadwaita's headerbar title is bold at the interface size, 'Adwaita
        // Sans 11' = 14.67px: the size of the sidebar rows under it.
        assert.ok(Math.abs(open.titleFont.size - 14.667) < 0.05, `open: the title is ${open.titleFont.size}px, not 11pt`);
        assert.equal(open.titleFont.weight, '700', 'open: the title is bold');
        assert.ok(open.items.menu.r <= edge && open.items.menu.r > edge - 12, `open: menu ends the sidebar header (r=${open.items.menu.r}, edge ${edge})`);
        if (open.items.search) assert.ok(open.items.search.l < 12, 'open: search starts the sidebar header');
        assert.ok(open.items.toggle.l >= edge && open.items.toggle.l < edge + 12, `open: the toggle sits just past the sidebar edge (l=${open.items.toggle.l})`);
        assert.ok(open.items.back.l >= open.items.toggle.r && open.items.back.l < open.items.toggle.r + 12, 'open: Back follows the toggle');

        // The menu must open anchored to its moved button: below it, overlapping
        // it horizontally, inside the window. OG positions a .dropdown-wrapper
        // inside the trigger; Logseq 2.x a Radix [role=menu] popup in a portal.
        await click('.toolbar-dots-btn');
        await waitFor(cdp, `[...document.querySelectorAll('.dropdown-wrapper, [role=menu]')].some((e) => e.getBoundingClientRect().width > 0)`, { label: 'the app menu to open', timeoutMs: 5000 });
        const drop = await cdp.evaluateJson(`(() => { const e = [...document.querySelectorAll('.dropdown-wrapper, [role=menu]')].find((x) => x.getBoundingClientRect().width > 0); const b = e.getBoundingClientRect(); return JSON.stringify({ l: b.left, r: b.right, t: b.top }); })()`);
        for (const type of ['keyDown', 'keyUp']) await cdp.call('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await new Promise((r) => setTimeout(r, 300));
        const menu = open.items.menu;
        assert.ok(drop.t >= menu.b - 1 && drop.t < menu.b + 24, `the menu opens right below its button (${JSON.stringify(drop)})`);
        assert.ok(drop.l < menu.r && drop.r > menu.l, `the menu opens over its button, not elsewhere (${JSON.stringify(drop)})`);
        assert.ok(drop.l >= 0 && drop.r <= open.width, 'the menu stays inside the window');

        // With the right sidebar open the window controls sit over it, so the
        // header's last control belongs near the main section's own edge.
        await click('.toggle-right-sidebar');
        await waitFor(cdp, `Boolean(document.querySelector('.ls-right-sidebar-open'))`, { label: 'the right sidebar to open', timeoutMs: 5000 });
        await new Promise((r) => setTimeout(r, 600));
        const right = await cdp.evaluateJson(`(() => { const main = document.querySelector('#head').getBoundingClientRect(); const last = document.querySelector('.toggle-right-sidebar').getBoundingClientRect(); return JSON.stringify({ gap: main.right - last.right }); })()`);
        await click('.toggle-right-sidebar');
        await waitFor(cdp, `!document.querySelector('.ls-right-sidebar-open')`, { label: 'the right sidebar to close', timeoutMs: 5000 });
        assert.ok(right.gap <= 16, `right sidebar open: ${Math.round(right.gap)}px between the last header control and the main section's edge`);
      } finally {
        await setOpen(wasOpen).catch(() => {});
      }
    },
  },

  {
    // Logseq's PDF viewer is the one state where the sidebar goes away without
    // the open-state class changing: `body.is-pdf-active` display:none's both
    // #left-sidebar and #left-menu and pads #app-container past a fixed overlay
    // holding the left ~42vw, so the header shrinks with it — but the class the
    // docked placements key on survives. Unguarded, the theme drew a 246px
    // sidebar header over no sidebar and squeezed .r until the window controls
    // landed on top of the plugin icons.
    //
    // The assertions are about the header, so they hold whether or not pdf.js
    // paints the page: `is-pdf-active` and the container appear on the click
    // either way. (The seeded asset is a real one-page PDF all the same —
    // tests/lib/scratch.mjs.)
    name: 'headerbar with a PDF open: no sidebar header, and nothing overlapping',
    needs: ['graph'],
    async run({ cdp }) {
      const before = await measureHeader(cdp);
      if (before.width < 640) return { skipped: `window is ${before.width}px; the docked layout starts at 640px` };

      // Through the plugin API, not the seeded journal: the scratch graph's
      // files give the sidebar its sections, but Logseq never indexes them, so
      // a block written to journals/*.md renders as an empty page. The PDF
      // itself is a real file in the graph's assets/ (tests/lib/scratch.mjs);
      // `../assets/` resolves from pages/, where this one lands.
      const notOpen = await openSeededPdf(cdp, 'pdf viewer');
      if (notOpen) return notOpen;
      try {
        await new Promise((r) => setTimeout(r, 800)); // the header's own padding transition
        // Still open? In this harness the viewer sometimes mounts and gives up
        // again (the same reason its toolbar never renders for a seeded PDF),
        // and measuring after that reads the ordinary sidebar-open header —
        // a stale state that looks exactly like a regression.
        if (!(await cdp.evaluate(`document.body.classList.contains('is-pdf-active')`))) {
          return { skipped: 'the viewer closed again before anything could be measured (harness limit, not the theme)' };
        }
        const pdf = await measureHeader(cdp);
        const surfaces = await probe(cdp, { l: ['#head > .l', 'backgroundColor'] });

        // The reported bug: the ✕ drawn over the journals-calendar icon.
        assert.deepEqual(pdf.overlaps, [], 'PDF open: header controls overlap');
        assert.deepEqual(pdf.blocked, [], 'PDF open: controls a pointer cannot reach');
        assert.deepEqual(pdf.dragged, [], 'PDF open: controls under a later window-drag region (a real press drags the window)');
        // No sidebar header: no block of sidebar colour, and no title over it.
        // Back to §3's base `.l` rule — transparent, so the bar's own fill shows
        // through. Comparing against #head's colour would not do: they are equal
        // only because .l paints nothing.
        assert.equal(surfaces.l, 'rgba(0, 0, 0, 0)', 'PDF open: .l still painted as a sidebar header');
        assert.equal(pdf.title, 'none', 'PDF open: a headerbar title with no sidebar under it');
        // The menu belongs to the sidebar and goes with it — and Logseq has
        // already taken away the toggle that would bring the sidebar back.
        assert.equal(pdf.items.menu, null, 'PDF open: the main menu outlived the sidebar');
        assert.equal(pdf.items.toggle, null, 'PDF open: Logseq hides #left-menu itself');
        // Search belongs to the sidebar as well, so Back/Forward start the bar.
        assert.equal(pdf.items.search, null, 'PDF open: search outlived the sidebar');
        assert.ok(pdf.items.back.l < 12, `PDF open: Back starts the bar (l=${pdf.items.back.l})`);
      } finally {
        await closePdf(cdp);
      }
    },
  },

  {
    // The viewer's floating surfaces as Adwaita OSD: one dark, translucent
    // treatment over *all three* of Logseq's page themes, because OSD sits over
    // document content whose colour the app does not control.
    //
    // This is the tier that matters for OSD. The static test proves the rules
    // exist and out-rank Logseq's on paper; only a running viewer proves they
    // win under each page theme, whose attribute lives on
    // .extensions__pdf-container — not on <html>.
    name: 'PDF viewer chrome is Adwaita OSD under every page theme',
    needs: ['graph'],
    async run({ cdp }) {
      const notOpen = await openSeededPdf(cdp, 'pdf osd');
      if (notOpen) return notOpen;
      try {
        // Same harness limit one step further on: the viewer mounts but pdf.js
        // never loads the seeded document, so its toolbar is never rendered.
        // Nothing to measure — report it rather than failing on it.
        try {
          await waitFor(cdp, `Boolean(document.querySelector('.extensions__pdf-toolbar .buttons'))`, {
            label: 'the PDF toolbar to render', timeoutMs: 15000,
          });
        } catch {
          return { skipped: 'the viewer opened but never rendered its toolbar for the seeded PDF (harness limit, not the theme)' };
        }

        // libadwaita's .osd, from default.css on this machine.
        const OSD_BG = 'rgba(0, 0, 0, 0.7)';
        const OSD_FG = 'rgba(255, 255, 255, 0.9)';

        // Logseq stores the page theme on the container itself; set it directly
        // rather than driving the settings popover, so the case measures all
        // three without depending on that popover's own markup.
        for (const pageTheme of ['light', 'dark', 'warm']) {
          await cdp.evaluate(`(() => { document.querySelector('.extensions__pdf-container').setAttribute('data-theme', ${JSON.stringify(pageTheme)}); return true; })()`);
          await new Promise((r) => setTimeout(r, 300));
          const got = await probe(cdp, {
            pill: ['.extensions__pdf-toolbar .buttons', 'backgroundColor'],
            pillFg: ['.extensions__pdf-toolbar .buttons', 'color'],
            // Logseq fades the bar into a solid gradient under the dark page
            // theme; OSD replaces it, so the bar is one thing in all three.
            bar: ['.extensions__pdf-toolbar', 'backgroundImage'],
            btnFg: ['.extensions__pdf-toolbar > .inner > .r a.button', 'color'],
            btnBg: ['.extensions__pdf-toolbar > .inner > .r a.button', 'backgroundColor'],
            pagerFg: ['.extensions__pdf-toolbar > .inner .pager > .nu input', 'color'],
          });
          assert.equal(got.pill, OSD_BG, `${pageTheme} page: the toolbar is not on the OSD ground`);
          assert.equal(got.pillFg, OSD_FG, `${pageTheme} page: the toolbar's foreground is not OSD`);
          assert.equal(got.bar, 'none', `${pageTheme} page: a gradient still paints behind the toolbar`);
          // The buttons inherit the OSD foreground rather than --ls-icon-color,
          // and stay transparent until hovered (GTK flat buttons).
          assert.equal(got.btnFg, OSD_FG, `${pageTheme} page: toolbar icons are not the OSD foreground`);
          assert.equal(got.btnBg, 'rgba(0, 0, 0, 0)', `${pageTheme} page: toolbar buttons are not flat`);
          assert.equal(got.pagerFg, OSD_FG, `${pageTheme} page: the pager keeps a colour of its own`);
        }

        // Centred over the page, as GTK centres a floating toolbar. Measured
        // against the PDF pane, not the window: the viewer is an overlay taking
        // the left ~42vw, and "centred" means centred in that.
        const centred = await cdp.evaluateJson(`(() => {
          const pane = document.querySelector('.extensions__pdf-container').getBoundingClientRect();
          const bar = document.querySelector('.extensions__pdf-toolbar .buttons').getBoundingClientRect();
          return JSON.stringify({ off: Math.abs((bar.left + bar.right) / 2 - (pane.left + pane.right) / 2), pane: pane.width, bar: bar.width });
        })()`);
        assert.ok(centred.off <= 2, `the toolbar is ${Math.round(centred.off)}px off the pane's centre (pane ${Math.round(centred.pane)}px, bar ${Math.round(centred.bar)}px)`);

        // The popovers the toolbar opens. Each is mounted only while visible, so
        // open it, measure, close it. They share .hls-popup-box, but each is
        // toggled by its own button — keyed on title, which both builds set.
        for (const [title, box] of [
          ['More settings', '.extensions__pdf-settings-inner.hls-popup-box'],
          ['Outline', '.extensions__pdf-outline.hls-popup-box'],
          ['Search', '.extensions__pdf-finder.hls-popup-box'],
        ]) {
          const button = `.extensions__pdf-toolbar a.button[title^=${JSON.stringify(title)}]`;
          if (!(await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(button)}))`))) continue;
          await realClick(cdp, button);
          await waitFor(cdp, `document.querySelector(${JSON.stringify(box)})?.getBoundingClientRect().width > 0`, {
            label: `the ${title} popover to open`, timeoutMs: 8000,
          });
          const got = await probe(cdp, { bg: [box, 'backgroundColor'], fg: [box, 'color'] });
          assert.equal(got.bg, OSD_BG, `${title}: not on the OSD ground`);
          assert.equal(got.fg, OSD_FG, `${title}: foreground is not OSD`);
          await realClick(cdp, button);
          await new Promise((r) => setTimeout(r, 300));
        }
      } finally {
        await closePdf(cdp);
      }
    },
  },

  {
    // The image action bar is the theme's other chrome-over-content surface,
    // and the one the builds disagree about: OG dims the whole image with
    // .asset-overlay and colours the bar, 2.x ships neither and drops the icons
    // straight onto the image at opacity .7. Both get §10's per-button OSD.
    //
    // Unlike the PDF cases this one renders reliably — an image asset needs no
    // click, so nothing depends on Logseq's asset-ref handler.
    name: 'image action bar is OSD over the image, on either build',
    needs: ['graph'],
    async run({ cdp }) {
      if (!(await renderPage(cdp, 'image osd', ['![regression](../assets/regression.png)']))) return NOT_PAINTING;
      try {
        await waitFor(cdp, `Boolean(document.querySelector('.asset-container .asset-action-btn'))`, {
          label: 'the image asset to render', timeoutMs: 15000,
        });
      } catch {
        return { skipped: 'the seeded image asset never rendered in this harness' };
      }

      const got = await probe(cdp, {
        btnBg: ['.asset-container .asset-action-btn', 'backgroundColor'],
        btnFg: ['.asset-container .asset-action-btn', 'color'],
        btnOpacity: ['.asset-container .asset-action-btn', 'opacity'],
        // OG only; absent in 2.x, where probe() reports '(missing)'.
        overlay: ['.asset-container .asset-overlay', 'display'],
      });
      assert.equal(got.btnBg, 'rgba(0, 0, 0, 0.7)', 'the action buttons are not on the OSD ground');
      assert.equal(got.btnFg, 'rgba(255, 255, 255, 0.9)', 'the action icons are not the OSD foreground');
      // Logseq dims them (.7 in 2.x, .8 in OG); an OSD button is opaque.
      assert.equal(got.btnOpacity, '1', 'the buttons are still dimmed');

      // Centred in the pill. Logseq 2.x makes these flex boxes; OG leaves them
      // `display: block`, so the icon sat on the text baseline — 4px below the
      // pill's top edge and 11px above its bottom.
      const icons = await cdp.evaluateJson(`(() => {
        const btns = [...document.querySelectorAll('.asset-container .asset-action-btn:not(.text-left)')];
        return JSON.stringify(btns.map((b) => {
          const r = b.getBoundingClientRect();
          const icon = b.querySelector('svg, .ui__icon');
          if (!icon) return null;
          const ir = icon.getBoundingClientRect();
          return { title: (b.title || '').slice(0, 20), above: ir.top - r.top, below: r.bottom - ir.bottom };
        }).filter(Boolean));
      })()`);
      assert.ok(icons.length, 'no icon buttons found to measure');
      const offCentre = icons.filter((i) => Math.abs(i.above - i.below) > 1)
        .map((i) => `${i.title}: ${Math.round(i.above)}px above, ${Math.round(i.below)}px below`);
      assert.deepEqual(offCentre, [], offCentre.join('\n  '));
      if (got.overlay !== '(missing)') {
        assert.equal(got.overlay, 'none', "OG's full-image scrim is still dimming the image");
      }
    },
  },

  {
    // libadwaita 1.8's `.navigation-sidebar > row` and Nautilus 49's 16px row
    // icon with 8px before the label; the label in GNOME's 'Adwaita Sans 11'.
    // Favorites / Recent keep Logseq's type, but their icons join the column.
    name: 'sidebar nav rows are Files’ rows; every row icon is 16px, in one column',
    async run({ cdp }) {
      // 2.x lists Recent only after a page has been visited.
      await cdp.evaluate(`window.logseq.api.push_state('all-pages'); true`);
      await new Promise((r) => setTimeout(r, 1500));
      const got = await cdp.evaluateJson(`(() => {
        const box = (e) => { const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height }; };
        const rows = [...document.querySelectorAll('#left-sidebar .nav-header a.item, #left-sidebar .sidebar-content-group a.item')];
        const icon = (a, sel) => { const i = a.querySelector(sel); if (!i) return null; const s = i.querySelector('svg') || i; const label = a.querySelector('.flex-1, .page-title'); return { icon: box(i), svg: box(s), label: label ? box(label) : null }; };
        return JSON.stringify({
          nav: rows.map((a) => { const c = getComputedStyle(a); return { row: box(a), font: parseFloat(c.fontSize), weight: c.fontWeight, opacity: c.opacity, radius: c.borderTopLeftRadius, ...icon(a, ':scope > .ui__icon') }; }),
          pages: [...document.querySelectorAll('#left-sidebar .nav-content-item .bd ul a, #left-sidebar a.link-item')].map((a) => icon(a, '.page-icon')).filter(Boolean),
        });
      })()`);
      assert.ok(got.nav.length >= 3, `found ${got.nav.length} nav rows`);
      const bad = [];
      got.nav.forEach((n, i) => {
        if (Math.abs(n.row.h - 36) > 0.5) bad.push(`row ${i} is ${n.row.h}px tall, not 36`);
        if (i && Math.abs(n.row.t - got.nav[i - 1].row.b - 2) > 0.5) bad.push(`row ${i} starts ${(n.row.t - got.nav[i - 1].row.b).toFixed(1)}px after the last, not 2`);
        if (Math.abs(n.font - 14.667) > 0.05) bad.push(`row ${i} label ${n.font}px, not 11pt`);
        if (n.weight !== '400') bad.push(`row ${i} weight ${n.weight}`);
        if (n.opacity !== '1') bad.push(`row ${i} dimmed to ${n.opacity}`);
        if (n.radius !== '9px') bad.push(`row ${i} radius ${n.radius}`);
        if (!n.icon) return bad.push(`row ${i} has no icon`);
        if (Math.abs(n.svg.w - 16) > 0.5 || Math.abs(n.svg.h - 16) > 0.5) bad.push(`row ${i} icon ${n.svg.w}x${n.svg.h}`);
        if (n.label && Math.abs(n.label.l - n.icon.r - 8) > 1) bad.push(`row ${i}: ${(n.label.l - n.icon.r).toFixed(1)}px icon→label, not 8`);
      });
      const column = got.nav[0].icon.l;
      got.pages.forEach((p, i) => {
        if (Math.abs(p.svg.w - 16) > 0.5) bad.push(`page row ${i} icon ${p.svg.w}px wide`);
        if (Math.abs(p.icon.l - column) > 1) bad.push(`page row ${i} icon at ${p.icon.l.toFixed(1)}, nav icons at ${column.toFixed(1)}`);
        if (p.label && Math.abs(p.label.l - p.icon.r - 8) > 1) bad.push(`page row ${i}: ${(p.label.l - p.icon.r).toFixed(1)}px icon→label, not 8`);
      });
      assert.deepEqual(bad, [], `${got.nav.length} nav rows, ${got.pages.length} page rows`);
      await cdp.evaluate(`location.hash = '#/'; true`);
    },
  },

  {
    // Both builds render Home only away from the home route, in different
    // markup: OG `.button[title=Home]` in a tooltip wrapper, 2.x an untitled
    // shui ghost button. Awesome UI's `[title=Home]` rule misses 2.x.
    name: '"Hide the Home button" hides it on both builds, and only it',
    async run({ cdp }) {
      const home = `document.querySelector('#head .ls-icon-home')?.closest('button')`;
      const state = () =>
        cdp.evaluateJson(`(() => {
          const b = ${home};
          const back = document.querySelector('#head .navigation.nav-left');
          return JSON.stringify({ home: b ? getComputedStyle(b).display : null, homeW: b ? b.getBoundingClientRect().width : 0, back: back ? back.getBoundingClientRect().width : 0 });
        })()`);
      await cdp.evaluate(`window.logseq.api.push_state('all-pages'); true`);
      try {
        await waitFor(cdp, `Boolean(${home})`, { label: 'the Home button to render off the home page', timeoutMs: 8000 }).catch(() => {});
        const off = await state();
        if (off.home === null) return { skipped: 'no Home button rendered off the home page (custom :default-home?)' };
        assert.notEqual(off.home, 'none', 'the Home button shows by default');
        assert.ok(off.homeW > 0, 'the Home button has a size by default');

        const on = await withSetting(cdp, 'hideHomeButton', true, 'ls-icon-home', state);
        assert.equal(on.home, 'none', 'the setting hides the Home button');
        assert.ok(on.back > 0, 'Back stays');

        assert.notEqual((await state()).home, 'none', 'turning the setting off brings it back');
      } finally {
        await cdp.evaluate(`location.hash = '#/'; true`);
      }
    },
  },

  {
    // Awesome UI pins the picker with position: fixed; the theme reorders the
    // sidebar's flex column instead (settings-css.ts), so these are geometry
    // checks: last in the column, flush with the window's bottom, the list
    // above it intact, reachable by a pointer, its menu inside the window.
    name: '"Graph picker at the bottom" moves it under the list, replacing Create',
    async run({ cdp }) {
      const measure = () =>
        cdp.evaluateJson(`(() => {
          const box = (e) => { if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom }; };
          const picker = document.querySelector('#left-sidebar nav.cp__menubar-repos > .ui__dropdown-trigger, #left-sidebar .sidebar-graphs');
          const list = document.querySelector('#left-sidebar .nav-contents-container, #left-sidebar .sidebar-contents-container');
          const row = document.querySelector('#left-sidebar .nav-header a.item, #left-sidebar .sidebar-header-container .sidebar-content-group');
          const create = document.querySelector('#left-sidebar .create');
          const p = box(picker);
          return JSON.stringify({
            picker: p, list: box(list), row: box(row), h: innerHeight,
            create: create ? getComputedStyle(create).display : null,
            reached: p ? picker.contains(document.elementFromPoint((p.l + p.r) / 2, (p.t + p.b) / 2)) : false,
          });
        })()`);
      const wasOpen = await cdp.evaluate(`Boolean(document.querySelector('.ls-left-sidebar-open'))`);
      if (!wasOpen) {
        await realClick(cdp, '#left-menu');
        await waitFor(cdp, `Boolean(document.querySelector('.ls-left-sidebar-open'))`, { label: 'the sidebar to open', timeoutMs: 5000 });
        await new Promise((r) => setTimeout(r, 600));
      }
      try {
        const before = await measure();
        const after = await withSetting(cdp, 'graphPickerAtBottom', true, 'sidebar-graphs', async () => {
          const m = await measure();
          if (!m.picker) return m;
          // Its menu must open inside the window, i.e. upward: OG positions a
          // .dropdown-wrapper inside the trigger, 2.x a Radix popup in a portal.
          await realClick(cdp, '#left-sidebar nav.cp__menubar-repos > .ui__dropdown-trigger a, #left-sidebar .cp__graphs-selector > a.item');
          await waitFor(cdp, `[...document.querySelectorAll('#left-sidebar .dropdown-wrapper, [data-radix-popper-content-wrapper] > *')].some((e) => e.getBoundingClientRect().height > 0)`, { label: 'the graph menu to open', timeoutMs: 5000 });
          m.menu = await cdp.evaluateJson(`(() => { const e = [...document.querySelectorAll('#left-sidebar .dropdown-wrapper, [data-radix-popper-content-wrapper] > *')].find((x) => x.getBoundingClientRect().height > 0); const b = e.getBoundingClientRect(); return JSON.stringify({ t: b.top, b: b.bottom, l: b.left }); })()`);
          for (const type of ['keyDown', 'keyUp']) await cdp.call('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
          await new Promise((r) => setTimeout(r, 300));
          return m;
        });

        if (after.create !== null) assert.equal(after.create, 'none', 'the Create button is replaced');
        if (!after.picker) {
          return { skipped: `no graph picker rendered (${after.create === 'none' ? 'Create hidden; ' : ''}OG draws it only with a current graph, which this harness cannot give it — issue #2)` };
        }
        const { picker, list, row, menu, h } = after;
        assert.ok(before.picker.t < before.list.t, 'without the setting the picker leads the sidebar');
        assert.ok(picker.t >= list.b - 0.5, `the picker sits below the list (picker top ${picker.t}, list bottom ${list.b})`);
        // -1: Logseq's own .wrap overshoots the window by a fraction (700.2px of 700).
        assert.ok(h - picker.b > -1 && h - picker.b < 12, `the picker ends at the window's bottom edge (${(h - picker.b).toFixed(1)}px short)`);
        assert.ok(list.b - list.t > 40, 'the list keeps its room above the picker');
        assert.ok(after.reached, 'a pointer at the picker reaches it');
        // The nav rows keep the inset their dissolved holder gave them.
        assert.ok(Math.abs(row.l - before.row.l) < 1 && Math.abs(row.r - before.row.r) < 1, `nav rows keep their inset (before ${JSON.stringify(before.row)}, after ${JSON.stringify(row)})`);
        assert.ok(menu.t >= 0 && menu.b <= h, `the graph menu opens inside the window (${JSON.stringify(menu)})`);

        const back = await measure();
        assert.ok(back.picker.t < back.list.t, 'turning the setting off puts the picker back on top');
      } finally {
        if (!wasOpen) await realClick(cdp, '#left-menu').catch(() => {});
      }
    },
  },

  {
    // Logseq fills the 3px handles with --primary on hover, while dragging
    // (.is-active / .is-resizing) and after a click (:focus). Elements with
    // Logseq's own classes stand in for the handles, so that the PDF pane and a
    // closed right sidebar are covered too; the cascade is the same.
    name: 'resize handles: no line on hover or drag, only the resize pointer',
    async run({ cdp }) {
      const states = await cdp.evaluateJson(`(async () => {
        const host = document.createElement('div');
        host.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#000';
        host.innerHTML = '<div class="cp__sidebar-left-layout is-open" style="position:absolute;display:block;left:100px;top:0;width:50px;height:300px"><span class="left-sidebar-resizer" style="right:0"></span></div>'
          + '<div class="cp__right-sidebar open" style="position:absolute;left:200px;top:0;width:50px;height:300px"><div class="resizer"></div></div>'
          + '<div style="position:absolute;left:300px;top:0;width:50px;height:300px"><span class="extensions__pdf-resizer"></span></div>';
        host.id = 'adw-resize-probe';
        document.body.append(host);
        return JSON.stringify(['.left-sidebar-resizer', '.resizer', '.extensions__pdf-resizer'].map((s) => {
          host.querySelector(s).style.transition = 'none'; // Logseq's 300ms delay + 300ms fade
          const b = host.querySelector(s).getBoundingClientRect();
          return { s, x: b.x + b.width / 2, y: 150 };
        }));
      })()`);
      try {
        for (const { s, x, y } of states) {
          const read = async () => {
            await new Promise((r) => setTimeout(r, 50));
            return cdp.evaluateJson(`(() => { const e = document.querySelector('#adw-resize-probe ${s}'); const c = getComputedStyle(e); return JSON.stringify({ hover: e.matches(':hover'), bg: c.backgroundColor, cursor: c.cursor }); })()`);
          };
          // The desktop's own mouse can move the pointer away while the window
          // is under it, so aim again until a reading was taken on the handle.
          let hovered;
          for (let i = 0; i < 10 && !hovered?.hover; i++) {
            await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
            hovered = await read();
          }
          assert.ok(hovered.hover, `the pointer is on ${s}`);
          assert.equal(hovered.bg, 'rgba(0, 0, 0, 0)', `${s} draws a line on hover`);
          assert.equal(hovered.cursor, 'col-resize', `${s} keeps the resize pointer`);
          await cdp.evaluate(`(() => { const e = document.querySelector('#adw-resize-probe ${s}'); e.classList.add('is-active'); e.parentElement.classList.add('is-resizing'); return true; })()`);
          assert.equal((await read()).bg, 'rgba(0, 0, 0, 0)', `${s} draws a line while dragging`);
        }
      } finally {
        await cdp.evaluate(`document.querySelector('#adw-resize-probe')?.remove(); true`);
      }
    },
  },
];
