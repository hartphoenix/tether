import { createMenu } from './menus';
import { createReaderNotice, type NoticeAction } from "./reader-notices";

export interface ChromeControlsOptions {
  notice: HTMLElement;
  zoomButton: HTMLButtonElement;
  zoomMenu: HTMLElement;
  zoomSlider: HTMLInputElement;
  zoomLabel: HTMLElement;
  onZoomChange: (scale: number) => void;
}

export interface ChromeControls {
  setNotice(message: string, timeout?: number, actions?: readonly NoticeAction[], command?: HTMLElement): number;
  clearNotice(token: number): void;
  setZoom(scale: number): void;
  getZoom(): number;
  destroy(): void;
}

const MIN_ZOOM = 75;
const MAX_ZOOM = 175;
const DEFAULT_ZOOM = 100;

function clampZoom(scale: number, fallback: number): number {
  if (!Number.isFinite(scale)) return fallback;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
}

export function createChromeControls(options: ChromeControlsOptions): ChromeControls {
  const {
    notice,
    zoomButton,
    zoomMenu,
    zoomSlider,
    zoomLabel,
    onZoomChange,
  } = options;

  let zoom = DEFAULT_ZOOM;
  const noticePresenter = createReaderNotice(notice);
  let destroyed = false;

  zoomButton.classList.add("wm-zoom-button");
  zoomMenu.classList.add("wm-zoom-menu", "tether-menu");

  function renderZoom(): void {
    const zoomText = `${zoom}%`;
    zoomLabel.textContent = zoomText;
    zoomLabel.setAttribute("aria-label", `Zoom: ${zoomText}`);
    zoomLabel.setAttribute("title", `Zoom: ${zoomText}`);
    zoomSlider.value = String(zoom);
    zoomButton.title = `Zoom · ${zoomText}`;
    zoomButton.setAttribute("aria-label", zoomButton.title);
  }

  function setZoom(nextZoom: number): void {
    if (destroyed) return;
    const clampedZoom = clampZoom(nextZoom, zoom);
    if (clampedZoom === zoom) {
      renderZoom();
      return;
    }
    zoom = clampedZoom;
    renderZoom();
    onZoomChange(zoom);
  }

  const dropdown = createMenu(zoomButton, zoomMenu, { pinWhileOpen: true });
  const toggleZoom = (event: Event): void => {
    event.stopPropagation();
    dropdown.toggle();
  };
  const changeZoom = (): void => setZoom(Number(zoomSlider.value));

  zoomButton.addEventListener("click", toggleZoom);
  zoomSlider.addEventListener("input", changeZoom);
  renderZoom();

  return {
    setNotice: noticePresenter.setNotice,
    clearNotice: noticePresenter.clearNotice,
    setZoom,
    getZoom: () => zoom,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      zoomButton.removeEventListener("click", toggleZoom);
      zoomSlider.removeEventListener("input", changeZoom);
      dropdown.destroy();
      noticePresenter.destroy();
    },
  };
}
