/* Adapted from Infinite Canvas's use-image-editor-viewport.ts (MIT).
 * Copyright (c) 2026 basketikun. See ../licenses/infinite-canvas.txt.
 */
(() => {
  const minZoom = 0.2;
  const maxZoom = 4;
  const zoomStep = 1.2;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  window.mountDesignCanvas = function (viewport, stage, zoomLabel) {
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
      viewport.setPointerCapture(event.pointerId);
      viewport.classList.add('canvas-dragging');
      event.preventDefault();
    });
    viewport.addEventListener('pointermove', event => {
      if (gesture?.id !== event.pointerId) return;
      const { card, origin } = gesture;
      const scale = card ? layout.zoom : 1;
      const x = origin.x + (event.clientX - gesture.x) / scale;
      const y = origin.y + (event.clientY - gesture.y) / scale;
      if (card) {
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
      if (!layout || !stage.children.length || gesture) return;
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      zoomAround(layout.zoom * (event.deltaY < 0 ? zoomStep : 1 / zoomStep), event.clientX - rect.left, event.clientY - rect.top);
    }, { passive: false });
    viewport.addEventListener('keydown', event => {
      if (event.target !== viewport || !layout) return;
      const steps = { ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40] };
      if (steps[event.key]) {
        event.preventDefault();
        layout.x += steps[event.key][0];
        layout.y += steps[event.key][1];
        draw();
      }
    });
    viewport.addEventListener('focusin', event => {
      const card = event.target.closest('[data-canvas-id]');
      if (!card || !layout) return;
      const cardRect = card.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      if (cardRect.right < bounds.left || cardRect.left > bounds.right || cardRect.bottom < bounds.top || cardRect.top > bounds.bottom) {
        layout.x += (bounds.left + bounds.right - cardRect.left - cardRect.right) / 2;
        layout.y += (bounds.top + bounds.bottom - cardRect.top - cardRect.bottom) / 2;
        draw();
      }
    });

    return {
      render(key, cards) {
        stop();
        if (!layouts.has(key)) layouts.set(key, { x: 16, y: 16, zoom: 1, positions: new Map() });
        layout = layouts.get(key);
        const added = [];
        for (const card of [...cards].reverse()) {
          const id = card.dataset.canvasId;
          if (!layout.positions.has(id)) {
            const existing = [...layout.positions.values()];
            const x = existing.length ? Math.max(...existing.map(position => position.x)) + 344 : 0;
            layout.positions.set(id, { x, y: 0 });
            added.push(card);
          }
          const { x, y } = layout.positions.get(id);
          card.style.left = `${x}px`;
          card.style.top = `${y}px`;
        }
        stage.replaceChildren(...cards);
        if (added.length) fit();
        draw();
      },
      fit,
      zoomIn: () => layout && zoomAround(layout.zoom * zoomStep),
      zoomOut: () => layout && zoomAround(layout.zoom / zoomStep),
    };
  };
})();
