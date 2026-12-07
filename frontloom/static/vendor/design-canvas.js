/* Adapted from Infinite Canvas's use-image-editor-viewport.ts (MIT).
 * Copyright (c) 2026 basketikun. See ../licenses/infinite-canvas.txt.
 */
(() => {
  const minZoom = 0.2;
  const maxZoom = 4;
  const zoomStep = 1.2;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  window.mountDesignCanvas = function (viewport, stage, zoomLabel, {grid = false} = {}) {
    const layouts = new Map();
    let layout;
    let gesture;

    function draw() {
      if (!layout) return;
      const { x, y, zoom } = layout;
      stage.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
      zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    }

    function zoomAround(nextZoom, x = viewport.clientWidth / 2, y = viewport.clientHeight / 2) {
      if (!layout) return;
      layout.fitted = false;
      const boundedZoom = clamp(nextZoom, minZoom, maxZoom);
      const ratio = boundedZoom / layout.zoom;
      layout.x = x - (x - layout.x) * ratio;
      layout.y = y - (y - layout.y) * ratio;
      layout.zoom = boundedZoom;
      draw();
    }

    function fit() {
      if (!layout || !stage.children.length || !viewport.clientWidth) return;
      const cards = [...stage.children];
      const left = Math.min(...cards.map(card => card.offsetLeft));
      const top = Math.min(...cards.map(card => card.offsetTop));
      const right = Math.max(...cards.map(card => card.offsetLeft + card.offsetWidth));
      const bottom = Math.max(...cards.map(card => card.offsetTop + card.offsetHeight));
      const width = right - left;
      const height = bottom - top;
      layout.zoom = clamp(Math.min((viewport.clientWidth - 32) / width, (viewport.clientHeight - 32) / height, 1), minZoom, maxZoom);
      layout.x = (viewport.clientWidth - width * layout.zoom) / 2 - left * layout.zoom;
      layout.y = (viewport.clientHeight - height * layout.zoom) / 2 - top * layout.zoom;
      layout.fitted = 'all';
      draw();
    }

    function fitCurrent(cardId) {
      if (!layout || !viewport.clientWidth) return;
      const card = [...stage.children].find(item => item.dataset.canvasId === cardId);
      if (!card) return fit();
      const image = card.querySelector('.image-button');
      const width = image?.offsetWidth || card.offsetWidth;
      const left = card.offsetLeft + (image?.offsetLeft || 0);
      layout.zoom = clamp((viewport.clientWidth - 32) / width, minZoom, maxZoom);
      layout.x = (viewport.clientWidth - width * layout.zoom) / 2 - left * layout.zoom;
      layout.y = 16 - card.offsetTop * layout.zoom;
      layout.fitted = 'current';
      layout.currentId = cardId;
      draw();
    }

    function arrange() {
      const available = viewport.clientWidth - 32;
      if (!layout || available <= 0 || !stage.children.length) return;
      const cards = [...stage.children];
      const single = cards.length === 1;
      // Keep thumbnails readable even on narrow viewports; pan to the next column.
      const columns = single ? 1 : Math.min(cards.length, clamp(Math.floor((available + 16) / 272), 2, 4));
      const width = single ? available : Math.max(220, Math.floor((available - (columns - 1) * 16) / columns));
      stage.dataset.layout = single ? 'single' : 'grid';
      for (const card of cards) card.style.width = `${width}px`;
      let y = 0;
      let rowHeight = 0;
      cards.forEach((card, index) => {
        const column = index % columns;
        if (index && !column) {
          y += rowHeight + 16;
          rowHeight = 0;
        }
        rowHeight = Math.max(rowHeight, card.offsetHeight);
        const id = card.dataset.canvasId;
        const position = layout.moved.has(id) ? layout.positions.get(id) : {x: column * (width + 16), y};
        layout.positions.set(id, position);
        card.style.left = `${position.x}px`;
        card.style.top = `${position.y}px`;
      });
    }

    function refit() {
      if (!layout || !viewport.clientWidth || !stage.children.length) return;
      if (layout.fitted === 'all') return fit();
      if (layout.fitted === 'current') return fitCurrent(layout.currentId);
      if (layout.fitted === 'default') Object.assign(layout, {x: 16, y: 16, zoom: 1});
      draw();
    }

    function stop() {
      gesture = undefined;
      viewport.classList.remove('canvas-dragging');
    }

    viewport.addEventListener('pointerdown', event => {
      if (!layout || event.button !== 0 || gesture) return;
      const handle = event.target.closest('[data-card-handle]');
      if (!handle && event.target !== viewport && event.target !== stage) return;
      const card = handle?.closest('[data-canvas-id]');
      const origin = card ? layout.positions.get(card.dataset.canvasId) : layout;
      gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, origin: { x: origin.x, y: origin.y }, card };
      (handle || viewport).focus({preventScroll: true});
      viewport.setPointerCapture(event.pointerId);
      viewport.classList.add('canvas-dragging');
      event.preventDefault();
    });
    viewport.addEventListener('pointermove', event => {
      if (gesture?.id !== event.pointerId) return;
      const { card, origin } = gesture;
      layout.fitted = false;
      const scale = card ? layout.zoom : 1;
      const x = origin.x + (event.clientX - gesture.x) / scale;
      const y = origin.y + (event.clientY - gesture.y) / scale;
      if (card) {
        layout.moved.add(card.dataset.canvasId);
        layout.positions.set(card.dataset.canvasId, { x, y });
        card.style.left = `${x}px`;
        card.style.top = `${y}px`;
      } else {
        Object.assign(layout, { x, y });
        draw();
      }
    });
    viewport.addEventListener('lostpointercapture', stop);
    viewport.addEventListener('wheel', event => {
      if (!layout || !stage.children.length || gesture || event.ctrlKey || event.metaKey || (grid && !viewport.contains(document.activeElement))) return;
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      zoomAround(layout.zoom * (event.deltaY < 0 ? zoomStep : 1 / zoomStep), event.clientX - rect.left, event.clientY - rect.top);
    }, { passive: false });
    viewport.addEventListener('keydown', event => {
      if (!layout || gesture) return;
      const handle = event.target.closest('[data-card-handle]');
      const card = handle?.closest('[data-canvas-id]');
      if (card && stage.contains(card)) {
        const offset = { ArrowLeft: [-24, 0], ArrowRight: [24, 0], ArrowUp: [0, -24], ArrowDown: [0, 24] }[event.key];
        const origin = layout.positions.get(card.dataset.canvasId);
        if (!offset || !origin) return;
        event.preventDefault();
        layout.fitted = false;
        const x = origin.x + offset[0] / layout.zoom;
        const y = origin.y + offset[1] / layout.zoom;
        layout.moved.add(card.dataset.canvasId);
        layout.positions.set(card.dataset.canvasId, { x, y });
        card.style.left = `${x}px`;
        card.style.top = `${y}px`;
        // Keep the focused handle reachable when moving it past a viewport edge.
        const bounds = viewport.getBoundingClientRect();
        const title = handle.getBoundingClientRect();
        if (title.right < bounds.left + 32 || title.left > bounds.right - 32) layout.x -= offset[0];
        if (title.bottom < bounds.top + 16 || title.top > bounds.bottom - 16) layout.y -= offset[1];
        draw();
        return;
      }
      if (event.target !== viewport || event.ctrlKey || event.metaKey || event.altKey || !stage.children.length) return;
      if (['+', '=', '-', '−', '0'].includes(event.key)) {
        event.preventDefault();
        if (event.key === '0') fit();
        else zoomAround(layout.zoom * (['+', '='].includes(event.key) ? zoomStep : 1 / zoomStep));
        return;
      }
      const steps = { ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40] };
      if (steps[event.key]) {
        event.preventDefault();
        layout.fitted = false;
        layout.x += steps[event.key][0];
        layout.y += steps[event.key][1];
        draw();
      }
    });
    viewport.addEventListener('focusin', event => {
      const card = event.target.closest('[data-canvas-id]');
      if (!card || !layout) return;
      const target = event.target.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      const reveal = (start, end, lower, upper) => {
        const padding = 6;
        if (start >= lower + padding && end <= upper - padding) return 0;
        if (end - start > upper - lower - 2 * padding) return lower + padding - start;
        return start < lower + padding ? lower + padding - start : upper - padding - end;
      };
      const dx = reveal(target.left, target.right, bounds.left, bounds.right);
      const dy = reveal(target.top, target.bottom, bounds.top, bounds.bottom);
      if (dx || dy) {
        layout.x += dx;
        layout.y += dy;
        layout.fitted = false;
        draw();
      }
    });

    if (grid && typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => { arrange(); refit(); });
      observer.observe(viewport);
    }
    return {
      render(key, cards) {
        stop();
        if (!layouts.has(key)) layouts.set(key, { x: 16, y: 16, zoom: 1, fitted: 'default', positions: new Map(), moved: new Set() });
        layout = layouts.get(key);
        stage.replaceChildren(...cards);
        arrange();
        if (cards.length === 1 && layout.fitted === 'default' && cards[0].querySelector('.image-button')) fitCurrent(cards[0].dataset.canvasId);
        else refit();
      },
      fit,
      fitCurrent,
      zoomIn: () => layout && zoomAround(layout.zoom * zoomStep),
      zoomOut: () => layout && zoomAround(layout.zoom / zoomStep),
    };
  };
})();
