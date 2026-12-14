import React, { useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';

const reduce = typeof window === 'undefined' ? null : window.matchMedia('(prefers-reduced-motion: reduce)');
const decel = 'cubic-bezier(.2,.77,.22,1)';
const canMove = () => !reduce.matches && document.documentElement.dataset.motion !== 'off';

// The highlight lives below the labels and is measured again after a resize.
// A second selection starts at the currently visible location, even mid-flight.
export function Glide({ selected, match = 'button[aria-pressed="true"]' }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const plate = ref.current;
    const host = plate.parentElement;
    const current = host.querySelector(match);
    if (!current) return;
    function position(animate) {
      const first = plate.getBoundingClientRect();
      const ready = plate.hasAttribute('data-ready');
      for (const a of plate.getAnimations()) a.cancel();
      Object.assign(plate.style, {
        left: current.offsetLeft + 'px',
        top: current.offsetTop + 'px',
        width: current.offsetWidth + 'px',
        height: current.offsetHeight + 'px',
      });
      plate.setAttribute('data-ready', '');
      if (!animate || !ready || !canMove() || !first.width) return;
      const last = plate.getBoundingClientRect();
      if (!last.width || !last.height) return;
      const dx = first.left - last.left,
        dy = first.top - last.top;
      if (Math.abs(dx) + Math.abs(dy) < 1) return;
      const sx = first.width / last.width,
        sy = first.height / last.height;
      const vertical = Math.abs(dy) > Math.abs(dx);
      plate.animate(
        [
          { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(' + sx + ',' + sy + ')' },
          {
            transform: vertical
              ? 'translateY(' + dy * 0.17 + 'px) scale(.99,1.1)'
              : 'translateX(' + dx * 0.15 + 'px) scale(1.08,.96)',
            offset: 0.48,
          },
          { transform: 'none' },
        ],
        { duration: vertical ? 265 : 225, easing: 'cubic-bezier(.24,.65,.23,1)' }
      );
    }
    position(true);
    let width = host.offsetWidth,
      height = host.offsetHeight,
      buttonWidth = current.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (width === host.offsetWidth && height === host.offsetHeight && buttonWidth === current.offsetWidth)
        return;
      width = host.offsetWidth;
      height = host.offsetHeight;
      buttonWidth = current.offsetWidth;
      position(false);
    });
    observer.observe(current);
    observer.observe(host);
    return () => observer.disconnect();
  }, [selected, match]);
  return <span className="glide" ref={ref} aria-hidden="true" />;
}

const presses = new WeakMap();
function kick(el, frames, duration) {
  presses.get(el)?.cancel();
  const a = el.animate(frames, { duration, easing: 'linear' });
  presses.set(el, a);
  a.onfinish = () => {
    if (presses.get(el) === a) presses.delete(el);
  };
}

// Coordinates are in the local viewport of the active dialog or page.
// The feedback never captures a pointer or fires another click.
function burst(button, event) {
  const isNode = button.matches('.node,.rs-track button');
  const isSwitch = button.matches('.switch');
  const target = button.querySelector('.disc,.rs-index') || button;
  const rect = target.getBoundingClientRect();
  const fromCenter = !event.detail || isNode || isSwitch;
  const x = fromCenter ? rect.x + rect.width / 2 : event.clientX;
  const y = fromCenter ? rect.y + rect.height / 2 : event.clientY;
  const accent =
    getComputedStyle(button)
      .getPropertyValue(isNode ? '--edge' : '--chart')
      .trim() || '#ff6bab';
  const fx = document.createElement('div');
  fx.className = 'press-fx';
  fx.setAttribute('aria-hidden', 'true');
  Object.assign(fx.style, { left: x + 'px', top: y + 'px', color: accent });
  const parent = button.closest('dialog') || button.closest('.app');
  if (!parent) return;
  parent.append(fx);
  const size = isNode ? rect.width : isSwitch ? 28 : 23;
  const duration = isNode ? 400 : isSwitch ? 295 : 260;
  function ring(delay, ratio, opacity) {
    const el = document.createElement('i');
    el.className = 'pulse-ring';
    el.style.width = el.style.height = size + 'px';
    el.style.marginLeft = el.style.marginTop = -size / 2 + 'px';
    fx.append(el);
    return el.animate(
      [
        { opacity: 0, transform: 'scale(.6)', easing: decel },
        { opacity, transform: 'scale(1.02)', offset: 0.14, easing: 'ease-out' },
        {
          opacity: opacity * 0.52,
          transform: 'scale(' + ratio * 0.87 + ')',
          offset: 0.58,
          easing: 'ease-out',
        },
        { opacity: 0, transform: 'scale(' + ratio + ')' },
      ],
      { duration, delay, fill: 'both' }
    );
  }
  const pulse = ring(0, isNode ? 2.05 : isSwitch ? 1.8 : 2.25, 0.91);
  if (isNode) {
    ring(42, 1.67, 0.72);
    for (let k = 0; k < 8; k++) {
      const a = ((k * 45 + 20) * Math.PI) / 180;
      const particle = document.createElement('span');
      particle.className = 'fleck';
      const near = size * 0.38,
        far = size * (k % 2 ? 1.11 : 1.34);
      const at = (r, s) =>
        'translate(' +
        Math.cos(a) * r +
        'px,' +
        Math.sin(a) * r +
        'px) rotate(' +
        (k * 45 + 65) +
        'deg) scale(' +
        s +
        ')';
      fx.append(particle);
      particle.animate(
        [
          { opacity: 0, transform: at(near, 0.4) },
          { opacity: 1, transform: at(size * 0.73, 1), offset: 0.22, easing: 'ease-out' },
          { opacity: 0, transform: at(far, 0.1) },
        ],
        { duration: 355, delay: (k % 2) * 15, fill: 'both' }
      );
    }
  }
  const clean = () => fx.remove();
  pulse.oncancel = clean;
  pulse.onfinish = clean;
  while (parent.querySelectorAll(':scope > .press-fx').length > 6)
    parent.querySelector(':scope > .press-fx')?.remove();
}
export function useControlMotion(enabled) {
  useLayoutEffect(() => {
    function sync() {
      const off = !enabled || reduce.matches;
      document.documentElement.dataset.motion = off ? 'off' : 'on';
      if (off) {
        for (const a of document.getAnimations()) if (a.effect?.target?.closest?.('.wx-app')) a.cancel();
        document.querySelectorAll('.press-fx').forEach((x) => x.remove());
      }
    }
    sync();
    // Give the player-style targets an immediate hit on contact. The native
    // click remains responsible for opening a panel, including keyboard use.
    const onContact = (e) => {
      if (!canMove() || e.button !== 0 || !e.isPrimary) return;
      const b = e.target.closest?.('.node:not(:disabled),.rs-track button:not(:disabled)');
      if (b) burst(b, e);
    };
    const feedback = (e) => {
      const b = e.target.closest?.('button:not(:disabled)');
      if (!b || !b.closest('.wx-app') || !canMove() || b.matches('.hit,[data-motion-skip]')) return;
      const node = b.matches('.node,.rs-track button');
      const small = b.matches('.switch');
      if (
        (node && !e.detail) ||
        small ||
        b.matches(
          '.pc-button,.btn,.iconbtn,.energy,.qq,.graphSwitch,.seg button,.navrow,.themes button,.search,.inline,.more,.brand button'
        )
      )
        burst(b, e);
      if (node) {
        const disc = b.querySelector('.disc,.rs-index');
        kick(
          disc,
          [
            { scale: '.87', filter: 'brightness(1.3)' },
            { scale: '1.13', filter: 'brightness(1.14)', offset: 0.36 },
            { scale: '.98', filter: 'brightness(1)', offset: 0.74 },
            { scale: '1', filter: 'none' },
          ],
          295
        );
      } else if (small) {
        kick(b, [{ scale: '.91 1.05' }, { scale: '1.055 .97', offset: 0.42 }, { scale: '1 1' }], 235);
      } else if (b.matches('.btn,.iconbtn,.energy,.qq,.graphSwitch,.more,.search,.brand button,.inline')) {
        kick(
          b,
          [
            { scale: '.95' },
            { scale: '1.035', offset: 0.38 },
            { scale: '.994', offset: 0.75 },
            { scale: '1' },
          ],
          235
        );
      }
    };
    document.addEventListener('pointerdown', onContact, true);
    document.addEventListener('click', feedback, true);
    reduce.addEventListener('change', sync);
    return () => {
      document.removeEventListener('pointerdown', onContact, true);
      document.removeEventListener('click', feedback, true);
      reduce.removeEventListener('change', sync);
    };
  }, [enabled]);
}

export function dismissDialog(dialog, close, compact) {
  if (!canMove() || !dialog?.open) {
    close();
    return;
  }
  if (dialog.dataset.leaving) return;
  dialog.dataset.leaving = 'true';
  const end = compact
    ? { opacity: 0, scale: '.96', translate: '0 5px' }
    : { opacity: 0, translate: '32px 0' };
  const a = dialog.animate([{}, end], { duration: 130, easing: 'ease-in', fill: 'forwards' });
  const done = () => {
    if (dialog.isConnected && dialog.open) close();
  };
  a.onfinish = done;
  a.oncancel = done;
}

// Transitions are interrupted, never queued. Both the theme and the controls
// update independently of when the browser finishes painting the reveal.
let lastReveal = null;
export function changeTheme(next, current, set) {
  if (next === current) return;
  if (!canMove() || !document.startViewTransition || document.querySelector('dialog[open]')) {
    set(next);
    return;
  }
  const button = document.activeElement;
  const rect = button instanceof HTMLElement ? button.getBoundingClientRect() : null;
  const x = rect && rect.width ? rect.x + rect.width / 2 : 0,
    y = rect && rect.height ? rect.y + rect.height / 2 : innerHeight;
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  lastReveal?.skipTransition();
  const vt = document.startViewTransition(() => flushSync(() => set(next)));
  lastReveal = vt;
  vt.ready
    .then(() => {
      document.documentElement.animate(
        { clipPath: [0, radius].map((r) => 'circle(' + r + 'px at ' + x + 'px ' + y + 'px)') },
        { duration: 400, easing: decel, pseudoElement: '::view-transition-new(root)' }
      );
    })
    .catch(() => {});
  vt.finished.finally(() => {
    if (lastReveal === vt) lastReveal = null;
  });
}

// Keep the segmented controls and the time series in sync. Matching the
// number of curve coordinates lets the SVG path change continuously.
function curve(values, w, h) {
  if (values.length === 1) return 'M0 ' + values[0] + ' L' + w + ' ' + values[0];
  const n = values.length - 1;
  const points = [];
  for (let k = 0; k <= 144; k++) {
    const t = (k * n) / 144;
    const i = Math.min(Math.floor(t), n - 1),
      u = t - i,
      v = 1 - u;
    const x = ((i + 3 * v * v * u * 0.42 + 3 * v * u * u * 0.58 + u * u * u) * w) / n;
    const y = values[i] + (values[i + 1] - values[i]) * u * u * (3 - 2 * u);
    points.push((k ? 'L' : 'M') + x.toFixed(2) + ' ' + y.toFixed(2));
  }
  return points.join(' ');
}
export function Trend({ points, w, h }) {
  const outline = useRef(null),
    fill = useRef(null),
    previous = useRef(null);
  const d = curve(
      points.map(([, y]) => y),
      w,
      h
    ),
    bottom = ' L' + w + ' ' + h + ' H0Z';
  useLayoutEffect(() => {
    if (previous.current && d !== previous.current && canMove() && CSS.supports('d', 'path("M0 0L10 10")')) {
      for (const [el, tail] of [
        [outline.current, ''],
        [fill.current, bottom],
      ]) {
        const flying = el.getAnimations();
        const start = flying.length ? getComputedStyle(el).d : 'path("' + previous.current + tail + '")';
        flying.forEach((a) => a.cancel());
        el.animate([{ d: start }, { d: 'path("' + d + tail + '")' }], {
          duration: 330,
          easing: 'cubic-bezier(.2,.77,.2,1)',
        });
      }
    }
    previous.current = d;
  }, [d, bottom]);
  return (
    <g className="trend">
      <path ref={fill} d={d + bottom} fill="url(#fill)" />
      <path
        ref={outline}
        d={d}
        stroke="var(--chart)"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
        fill="none"
      />
    </g>
  );
}
